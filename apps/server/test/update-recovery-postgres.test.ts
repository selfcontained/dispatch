import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import pg from "pg";
import {
  createPostgresBackup,
  restorePostgresBackup,
  verifyPostgresBackup,
  verifyRestoredPostgresDatabase,
  type PostgresBackupMetadata,
  type PostgresRecoveryPolicy,
  type PostgresTools,
} from "../src/update-recovery/postgres.js";
import {
  getTestDatabaseUrl,
  runTestMigrations,
  setupTestDb,
  teardownTestDb,
} from "./db/setup.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

/** Prefer the fixture container's tools so PATH cannot select another PostgreSQL major. */
function testTools(): PostgresTools | undefined {
  const run = process.env.DISPATCH_DB_NAME;
  const container =
    process.env.DISPATCH_TEST_POSTGRES_CONTAINER ??
    (run?.startsWith("servertest-") ? `dispatch-postgres-${run}` : undefined);
  if (container) {
    if (
      !/^dispatch-(?:ci-(?:pg[0-9]+-)?[0-9]+|release-verify-pg-[0-9]+|postgres-servertest-[a-zA-Z0-9-]+|postgres-agt_[a-f0-9]{12})$/.test(
        container
      )
    )
      throw new Error(
        "Recovery test tools require an explicitly identified isolated test container"
      );
    const args = [
      "exec",
      "-i",
      ...[
        "PGHOST",
        "PGPORT",
        "PGUSER",
        "PGPASSWORD",
        "PGDATABASE",
        "PGSSLMODE",
        "PGAPPNAME",
      ].flatMap((k) => ["-e", k]),
      container,
    ];
    return {
      pgDump: {
        command: "docker",
        args: [...args, "pg_dump"],
        env: { PGPORT: "5432", PGHOST: "127.0.0.1" },
      },
      pgRestore: {
        command: "docker",
        args: [...args, "pg_restore"],
        env: { PGPORT: "5432", PGHOST: "127.0.0.1" },
      },
    };
  }
  try {
    execFileSync("pg_dump", ["--version"], { stdio: "ignore" });
    execFileSync("pg_restore", ["--version"], { stdio: "ignore" });
    return;
  } catch {
    throw new Error(
      "Install matching pg_dump/pg_restore for externally supplied TEST_DATABASE_URL"
    );
  }
}

describe("PostgreSQL logical recovery (real isolated PostgreSQL)", () => {
  let directory: string;
  let databaseUrl: string;
  let observer: pg.Client;
  let policy: PostgresRecoveryPolicy;
  let tools: PostgresTools | undefined;
  let metadata: PostgresBackupMetadata;
  let archivePath: string;
  let largeObjectOid: number;
  const recoveredNames: string[] = [];
  // Recovery requires no other source sessions. Pool maxUses/release starts
  // teardown but its query promise does not await the client's end event.
  async function closeSource(client: pg.Client) {
    const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0]
      .pid;
    await client.end();
    await vi.waitFor(async () => {
      expect(
        (
          await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1", [
            pid,
          ])
        ).rowCount
      ).toBe(0);
    });
  }
  async function sourceQuery(text: string, values?: unknown[]) {
    const client = new pg.Client({ connectionString: databaseUrl });
    try {
      await client.connect();
      return await client.query(text, values);
    } finally {
      await closeSource(client);
    }
  }

  async function withoutLeakedRecovery(work: () => Promise<unknown>) {
    // Observe this operation's CREATEs, not every concurrently running suite's
    // disposable databases in the shared PostgreSQL catalog.
    const queries = vi.spyOn(pg.Client.prototype, "query");
    try {
      await work();
    } finally {
      const names = queries.mock.calls.flatMap(([sql]) => {
        const match =
          typeof sql === "string" &&
          sql.match(/^CREATE DATABASE "(dispatch_recovery_[a-f0-9]{32})"/);
        return match ? [match[1]!] : [];
      });
      queries.mockRestore();
      for (const name of names) {
        expect(
          (
            await sourceQuery("SELECT 1 FROM pg_database WHERE datname=$1", [
              name,
            ])
          ).rowCount
        ).toBe(0);
      }
    }
  }

  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL)
      throw new Error("Run via the isolated server-test script");
    await setupTestDb();
    await runTestMigrations();
    databaseUrl = getTestDatabaseUrl();
    observer = new pg.Client({
      connectionString: process.env.TEST_DATABASE_URL,
    });
    await observer.connect();
    const url = new URL(databaseUrl);
    policy = {
      kind: "dedicated-owned",
      database: url.pathname.slice(1),
      owner: decodeURIComponent(url.username),
      host: url.hostname,
      port: Number(url.port || 5432),
    };
    tools = testTools();
    directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "dispatch-postgres-recovery-"))
    );
    archivePath = path.join(directory, "database.dump");
    await sourceQuery(
      "INSERT INTO agents (id,name,status,cwd) VALUES ('recovery-agent','Recovery agent','idle','/tmp/recovery')"
    );
    await sourceQuery(
      "INSERT INTO settings (key,value) VALUES ('recovery-test','private-secret-setting')"
    );
    await sourceQuery(
      "INSERT INTO sessions (token,expires_at) VALUES ('recovery-session', now() + interval '1 day')"
    );
    largeObjectOid = (
      await sourceQuery(
        "SELECT lo_from_bytea(0, decode('decafbad','hex')) AS oid"
      )
    ).rows[0].oid;
    await sourceQuery(
      "CREATE TABLE recovery_sequence (id serial PRIMARY KEY, payload bytea); INSERT INTO recovery_sequence (payload) VALUES (decode('aabbcc','hex'))"
    );
  }, 60_000);
  afterAll(async () => {
    for (const name of recoveredNames) {
      if (!/^dispatch_recovery_[a-f0-9]{32}$/.test(name))
        throw new Error("unexpected owned database name");
      await sourceQuery(`DROP DATABASE "${name}"`);
    }
    await teardownTestDb();
    await observer?.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  it("rejects an idle source client without terminating it", async () => {
    const other = new pg.Client({ connectionString: databaseUrl });
    try {
      await other.connect();
      await expect(
        createPostgresBackup({
          databaseUrl,
          policy,
          tools,
          outputPath: path.join(directory, "busy.dump"),
        })
      ).rejects.toThrow("other database connections");
      expect((await other.query("SELECT 1 AS alive")).rows[0].alive).toBe(1);
      await expect(stat(path.join(directory, "busy.dump"))).rejects.toThrow();
    } finally {
      await closeSource(other);
    }
  });
  it("waits for its locally closed backend to exit before enforcing the guard", async () => {
    const end = pg.Client.prototype.end;
    // Keep the server backend in a query after node-pg closes its local socket.
    // Only the first recovery client is delayed; the observer and foreign
    // client guard keep their ordinary behavior.
    const delayed = vi
      .spyOn(pg.Client.prototype, "end")
      .mockImplementationOnce(async function (this: pg.Client) {
        const pid = Reflect.get(this, "processID");
        void this.query("SELECT pg_sleep(1)").catch(() => {});
        await vi.waitFor(async () => {
          expect(
            (
              await observer.query(
                "SELECT wait_event FROM pg_stat_activity WHERE pid=$1",
                [pid]
              )
            ).rows[0]?.wait_event
          ).toBe("PgSleep");
        });
        await end.call(this);
      });
    try {
      await createPostgresBackup({
        databaseUrl,
        policy,
        tools,
        outputPath: path.join(directory, "delayed-close.dump"),
      });
    } finally {
      delayed.mockRestore();
    }
  }, 60_000);
  it("waits for a completed dump tool's tagged backend to exit", async () => {
    const script = path.join(directory, "delayed-tool.cjs");
    const delegate = tools?.pgDump ?? { command: "pg_dump" };
    await writeFile(
      script,
      `
      const { execFileSync } = require('node:child_process');
      const { Client } = require(${JSON.stringify(createRequire(import.meta.url).resolve("pg"))});
      const delegate = ${JSON.stringify(delegate)};
      (async () => {
        execFileSync(delegate.command, [...(delegate.args || []), ...process.argv.slice(2)],
          { stdio: 'inherit', env: { ...process.env, ...delegate.env } });
        if (process.argv.includes('--version')) return;
        const db = new Client();
        const observer = new Client();
        await db.connect();
        await observer.connect();
        void db.query('SELECT pg_sleep(2)').catch(() => {});
        while ((await observer.query('SELECT wait_event FROM pg_stat_activity WHERE pid=$1', [db.processID])).rows[0]?.wait_event !== 'PgSleep')
          await new Promise(resolve => setImmediate(resolve));
        await db.end();
        await observer.end();
      })().catch(() => process.exit(1));
    `
    );
    await createPostgresBackup({
      databaseUrl,
      policy,
      tools: {
        ...tools,
        pgDump: { command: process.execPath, args: [script] },
      },
      outputPath: path.join(directory, "delayed-tool.dump"),
    });
  }, 60_000);

  it("allows autovacuum activity while still checking application sessions", async () => {
    const query = pg.Client.prototype.query;
    const execute = (db: pg.Client, args: unknown[]) =>
      Reflect.apply(query, db, args);
    // Give each guard a real PostgreSQL view with one synthetic autovacuum
    // row. Forcing the background worker itself would make readiness depend
    // on PostgreSQL's maintenance scheduler.
    const queries = vi
      .spyOn(pg.Client.prototype, "query")
      .mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        if (typeof args[0] === "string" && args[0].includes("AS connected")) {
          return (async () => {
            await execute(this, [
              `CREATE TEMP VIEW pg_stat_activity AS
            SELECT * FROM pg_catalog.pg_stat_activity
            UNION ALL SELECT (jsonb_populate_record(NULL::pg_catalog.pg_stat_activity,
              to_jsonb(a) || jsonb_build_object('pid', -1, 'backend_type', 'autovacuum worker'))).*
            FROM pg_catalog.pg_stat_activity a WHERE pid=pg_backend_pid()`,
            ]);
            return execute(this, args);
          })();
        }
        return execute(this, args);
      });
    try {
      const other = new pg.Client({ connectionString: databaseUrl });
      try {
        await other.connect();
        await expect(
          createPostgresBackup({
            databaseUrl,
            policy,
            tools,
            outputPath: path.join(directory, "busy-autovacuum.dump"),
          })
        ).rejects.toThrow("other database connections");
        expect((await other.query("SELECT 1 AS alive")).rows[0].alive).toBe(1);
      } finally {
        await closeSource(other);
      }
      await createPostgresBackup({
        databaseUrl,
        policy,
        tools,
        outputPath: path.join(directory, "autovacuum.dump"),
      });
    } finally {
      queries.mockRestore();
    }
  }, 60_000);

  it("creates a private custom archive and verifies an actual disposable restore", async () => {
    metadata = await createPostgresBackup({
      databaseUrl,
      policy,
      tools,
      outputPath: archivePath,
    });
    expect((await readFile(archivePath)).subarray(0, 5).toString()).toBe(
      "PGDMP"
    );
    expect((await stat(archivePath)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(metadata)).not.toContain("private-secret-setting");
    const before = await sourceQuery(
      "SELECT datname, oid FROM pg_database WHERE datname = current_database() ORDER BY datname"
    );
    await withoutLeakedRecovery(() =>
      verifyPostgresBackup({
        databaseUrl,
        policy,
        tools,
        archivePath,
        metadata,
      })
    );
    expect(
      (
        await sourceQuery(
          "SELECT datname, oid FROM pg_database WHERE datname = current_database() ORDER BY datname"
        )
      ).rows
    ).toEqual(before.rows);
  }, 60_000);
  it("restores the baseline into a new database and retains the failed database and schema", async () => {
    const migrations = (
      await sourceQuery("SELECT * FROM pgmigrations ORDER BY id")
    ).rows;
    await sourceQuery(
      "UPDATE settings SET value='failed-new-version' WHERE key='recovery-test'; ALTER TABLE agents ADD COLUMN failed_migration text"
    );
    const result = await restorePostgresBackup({
      databaseUrl,
      policy,
      tools,
      archivePath,
      metadata,
    });
    const restoredName = new URL(result.databaseUrl).pathname.slice(1);
    recoveredNames.push(restoredName);
    expect(restoredName).not.toBe(policy.database);
    const receipt = {
      databaseUrl: result.databaseUrl,
      databaseOid: result.databaseOid,
      policy,
      metadata,
      tools,
    };
    await verifyRestoredPostgresDatabase(receipt);
    await expect(
      verifyRestoredPostgresDatabase({ ...receipt, databaseOid: "0" })
    ).rejects.toThrow("identity mismatch");
    await expect(
      verifyRestoredPostgresDatabase({
        ...receipt,
        metadata: { ...metadata, fingerprint: "wrong" },
      })
    ).rejects.toThrow("do not match");
    const restored = new pg.Pool({ connectionString: result.databaseUrl });
    try {
      expect(
        (
          await restored.query("SELECT encode(lo_get($1), 'hex') AS bytes", [
            largeObjectOid,
          ])
        ).rows[0].bytes
      ).toBe("decafbad");
      expect(
        (
          await restored.query(
            "SELECT value FROM settings WHERE key='recovery-test'"
          )
        ).rows[0].value
      ).toBe("private-secret-setting");
      expect(
        (
          await restored.query(
            "SELECT id FROM agents WHERE id='recovery-agent'"
          )
        ).rowCount
      ).toBe(1);
      expect(
        (
          await restored.query(
            "SELECT token FROM sessions WHERE token='recovery-session'"
          )
        ).rowCount
      ).toBe(1);
      expect(
        (await restored.query("SELECT * FROM pgmigrations ORDER BY id")).rows
      ).toEqual(migrations);
      expect(
        (
          await restored.query(
            "INSERT INTO recovery_sequence(payload) VALUES ('x') RETURNING id"
          )
        ).rows[0].id
      ).toBe(2);
      expect(
        (
          await restored.query(
            "SELECT column_name FROM information_schema.columns WHERE table_name='agents' AND column_name='failed_migration'"
          )
        ).rowCount
      ).toBe(0);
      expect(
        (
          await sourceQuery(
            "SELECT value FROM settings WHERE key='recovery-test'"
          )
        ).rows[0].value
      ).toBe("failed-new-version");
      expect(
        (await sourceQuery("SELECT failed_migration FROM agents")).rowCount
      ).toBe(1);
    } finally {
      await restored.end();
      await vi.waitFor(async () =>
        expect(
          (
            await observer.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname=$1",
              [restoredName]
            )
          ).rowCount
        ).toBe(0)
      );
    }
  }, 60_000);
  it("fails closed for shared/external/mismatched enrollment and incompatible tools", async () => {
    for (const changed of [
      { ...policy, kind: "shared" },
      { ...policy, database: "postgres" },
      { ...policy, owner: "other" },
    ]) {
      await expect(
        createPostgresBackup({
          databaseUrl,
          policy: changed as PostgresRecoveryPolicy,
          tools,
          outputPath: path.join(directory, "rejected"),
        })
      ).rejects.toThrow("enrollment");
    }
    const remote = new URL(databaseUrl);
    remote.hostname = "db.example.com";
    await expect(
      createPostgresBackup({
        databaseUrl: remote.toString(),
        policy: { ...policy, host: "db.example.com" },
        outputPath: path.join(directory, "remote"),
      })
    ).rejects.toThrow("enrollment");
    const mismatch = {
      command: process.execPath,
      args: ["-e", "console.log('pg_dump (PostgreSQL) 1.0')", "--"],
    };
    await expect(
      createPostgresBackup({
        databaseUrl,
        policy,
        tools: { pgDump: mismatch },
        outputPath: path.join(directory, "bad-major"),
      })
    ).rejects.toThrow("matching PostgreSQL major");
  });
  it("rejects tampered archives and fingerprint mismatch without touching source", async () => {
    const corrupt = path.join(directory, "corrupt.dump");
    await writeFile(corrupt, "invalid", { mode: 0o600 });
    await expect(
      verifyPostgresBackup({
        databaseUrl,
        policy,
        tools,
        archivePath: corrupt,
        metadata,
      })
    ).rejects.toThrow("integrity");
    const before = await sourceQuery(
      "SELECT datname, oid FROM pg_database WHERE datname = current_database() ORDER BY datname"
    );
    await expect(
      withoutLeakedRecovery(() =>
        verifyPostgresBackup({
          databaseUrl,
          policy,
          tools,
          archivePath,
          metadata: { ...metadata, fingerprint: "invalid" },
        })
      )
    ).rejects.toThrow("do not match");
    expect(
      (
        await sourceQuery(
          "SELECT datname, oid FROM pg_database WHERE datname = current_database() ORDER BY datname"
        )
      ).rows
    ).toEqual(before.rows);
  }, 60_000);
  it("recovers for a non-superuser owner without CONNECT on postgres", async () => {
    const role = `recovery_owner_${randomUUID().replaceAll("-", "")}`;
    const database = `${role}_db`;
    await observer.query("SELECT pg_advisory_lock(8675310)");
    const publicConnect = (
      await observer.query(`SELECT EXISTS (
      SELECT 1 FROM pg_database d, LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
      WHERE d.datname='postgres' AND a.grantee=0 AND a.privilege_type='CONNECT'
    ) AS allowed`)
    ).rows[0].allowed;
    const ownedUrl = new URL(databaseUrl);
    ownedUrl.username = role;
    ownedUrl.password = "test-only-secret";
    ownedUrl.pathname = `/${database}`;
    try {
      await sourceQuery(
        `CREATE ROLE "${role}" LOGIN CREATEDB NOSUPERUSER PASSWORD 'test-only-secret'`
      );
      await sourceQuery(`CREATE DATABASE "${database}" OWNER "${role}"`);
      const owned = new pg.Client({ connectionString: ownedUrl.toString() });
      await owned.connect();
      try {
        await owned.query(
          "CREATE TABLE pgmigrations (id integer PRIMARY KEY, name text); INSERT INTO pgmigrations VALUES (1, 'fixture')"
        );
      } finally {
        const pid = (await owned.query("SELECT pg_backend_pid() AS pid"))
          .rows[0].pid;
        await owned.end();
        await vi.waitFor(async () =>
          expect(
            (
              await observer.query(
                "SELECT 1 FROM pg_stat_activity WHERE pid=$1",
                [pid]
              )
            ).rowCount
          ).toBe(0)
        );
      }
      // The fixture server is isolated. Its admin role remains a superuser;
      // restore the existing PUBLIC privilege exactly when leaving the test.
      if (publicConnect)
        await observer.query("REVOKE CONNECT ON DATABASE postgres FROM PUBLIC");
      const maintenanceUrl = new URL(ownedUrl);
      maintenanceUrl.pathname = "/postgres";
      const denied = new pg.Client({
        connectionString: maintenanceUrl.toString(),
      });
      try {
        await expect(denied.connect()).rejects.toMatchObject({ code: "42501" });
      } finally {
        await denied.end();
      }
      const ownedPolicy = { ...policy, database, owner: role };
      const foreignUrl = new URL(databaseUrl);
      foreignUrl.pathname = `/${database}`;
      const foreign = new pg.Client({
        connectionString: foreignUrl.toString(),
      });
      try {
        await foreign.connect();
        const foreignPid = (
          await foreign.query("SELECT pg_backend_pid() AS pid")
        ).rows[0].pid;
        const limited = new pg.Client({
          connectionString: ownedUrl.toString(),
        });
        await limited.connect();
        try {
          // A non-superuser cannot see another role's backend type. Unknown
          // activity must remain blocking, rather than matching maintenance.
          expect(
            (
              await limited.query(
                "SELECT backend_type FROM pg_stat_activity WHERE pid=$1",
                [foreignPid]
              )
            ).rows[0].backend_type
          ).toBeNull();
        } finally {
          await closeSource(limited);
        }
        await expect(
          createPostgresBackup({
            databaseUrl: ownedUrl.toString(),
            policy: ownedPolicy,
            tools,
            outputPath: path.join(directory, "foreign-role.dump"),
          })
        ).rejects.toThrow("other database connections");
        expect((await foreign.query("SELECT 1 AS alive")).rows[0].alive).toBe(
          1
        );
      } finally {
        await closeSource(foreign);
      }
      const outputPath = path.join(directory, "restricted-owner.dump");
      const saved = await createPostgresBackup({
        databaseUrl: ownedUrl.toString(),
        policy: ownedPolicy,
        tools,
        outputPath,
      });
      await verifyPostgresBackup({
        databaseUrl: ownedUrl.toString(),
        policy: ownedPolicy,
        tools,
        archivePath: outputPath,
        metadata: saved,
      });
    } finally {
      if (publicConnect)
        await observer.query("GRANT CONNECT ON DATABASE postgres TO PUBLIC");
      await sourceQuery(`DROP DATABASE IF EXISTS "${database}"`);
      await sourceQuery(`DROP ROLE IF EXISTS "${role}"`);
      await observer.query("SELECT pg_advisory_unlock(8675310)");
    }
  }, 60_000);

  it("requires CREATEDB capability and ownership before writing any archive", async () => {
    const role = `recovery_limited_${randomUUID().replaceAll("-", "")}`;
    const database = `${role}_db`;
    await sourceQuery(
      `CREATE ROLE "${role}" LOGIN PASSWORD 'test-only-secret' NOCREATEDB`
    );
    try {
      await sourceQuery(`CREATE DATABASE "${database}" OWNER "${role}"`);
      const limitedUrl = new URL(databaseUrl);
      limitedUrl.username = role;
      limitedUrl.password = "test-only-secret";
      limitedUrl.pathname = `/${database}`;
      await expect(
        createPostgresBackup({
          databaseUrl: limitedUrl.toString(),
          policy: { ...policy, database, owner: role },
          tools,
          outputPath: path.join(directory, "no-privilege"),
        })
      ).rejects.toThrow("CREATEDB prerequisite");
      await expect(
        stat(path.join(directory, "no-privilege"))
      ).rejects.toThrow();
    } finally {
      await sourceQuery(`DROP DATABASE IF EXISTS "${database}"`);
      await sourceQuery(`DROP ROLE "${role}"`);
    }
  });
  it("refuses symlinked archives and output replacement", async () => {
    const alias = path.join(directory, "alias.dump");
    await symlink(archivePath, alias);
    await expect(
      verifyPostgresBackup({
        databaseUrl,
        policy,
        tools,
        archivePath: alias,
        metadata,
      })
    ).rejects.toThrow("archive integrity or permissions failed");
    const original = await readFile(archivePath);
    await expect(
      createPostgresBackup({
        databaseUrl,
        policy,
        tools,
        outputPath: archivePath,
      })
    ).rejects.toThrow("operation failed");
    expect(await readFile(archivePath)).toEqual(original);
  });
  it("rejects named pipes without blocking archive reads or post-dump rereads", async () => {
    const fifo = path.join(directory, "fifo.dump");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    const started = Date.now();
    await expect(
      verifyPostgresBackup({
        databaseUrl,
        policy,
        tools,
        archivePath: fifo,
        metadata,
      })
    ).rejects.toThrow("archive integrity or permissions failed");
    await expect(
      restorePostgresBackup({
        databaseUrl,
        policy,
        tools,
        archivePath: fifo,
        metadata,
      })
    ).rejects.toThrow("archive integrity or permissions failed");
    const substituted = path.join(directory, "substituted.dump");
    const script = path.join(directory, "substitute-dump.cjs");
    await writeFile(
      script,
      `
      if (process.argv.includes('--version')) console.log('pg_dump (PostgreSQL) ${metadata.serverMajor}.0');
      else {
        require('node:fs').unlinkSync(${JSON.stringify(substituted)});
        require('node:child_process').execFileSync('mkfifo', ['-m','600',${JSON.stringify(substituted)}]);
      }
    `
    );
    await expect(
      createPostgresBackup({
        databaseUrl,
        policy,
        outputPath: substituted,
        tools: {
          ...tools,
          pgDump: { command: process.execPath, args: [script] },
        },
        timeoutMs: 2000,
      })
    ).rejects.toThrow("archive integrity or permissions failed");
    expect(Date.now() - started).toBeLessThan(5000);
  }, 7000);
  it("holds SHARE locks against row writes and DDL until the exported-snapshot dump finishes", async () => {
    const script = path.join(directory, "locked-dump.cjs");
    const ready = path.join(directory, "dump-ready");
    const proceed = path.join(directory, "dump-proceed");
    const delegate = tools?.pgDump ?? { command: "pg_dump" };
    await writeFile(
      script,
      `
      const fs = require('node:fs');
      const { execFileSync } = require('node:child_process');
      const delegate = ${JSON.stringify(delegate)};
      (async () => {
        if (!process.argv.includes('--version')) {
          fs.writeFileSync(${JSON.stringify(ready)}, 'ready', {mode:384});
          while (!fs.existsSync(${JSON.stringify(proceed)})) await new Promise(resolve => setTimeout(resolve, 10));
        }
        execFileSync(delegate.command, [...(delegate.args || []), ...process.argv.slice(2)],
          {stdio:'inherit', env:{...process.env, ...delegate.env}});
      })().catch(() => process.exit(1));
    `
    );
    const outputPath = path.join(directory, "locked.dump");
    const pending = createPostgresBackup({
      databaseUrl,
      policy,
      outputPath,
      tools: {
        ...tools,
        pgDump: { command: process.execPath, args: [script] },
      },
    });
    // Install a rejection handler immediately while waiting for the barrier.
    void pending.catch(() => {});
    try {
      await expect
        .poll(() => readFile(ready, "utf8").catch(() => ""), {
          timeout: 10_000,
        })
        .toBe("ready");
      const writer = new pg.Client({ connectionString: databaseUrl });
      await writer.connect();
      try {
        await writer.query("SET lock_timeout='100ms'");
        await expect(
          writer.query(
            "UPDATE settings SET value='unexpected' WHERE key='recovery-test'"
          )
        ).rejects.toMatchObject({ code: "55P03" });
        await expect(
          writer.query("ALTER TABLE agents ADD COLUMN unexpected_column text")
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await closeSource(writer);
      }
    } finally {
      await writeFile(proceed, "go");
    }
    const saved = await pending;
    await verifyPostgresBackup({
      databaseUrl,
      policy,
      tools,
      archivePath: outputPath,
      metadata: saved,
    });
  }, 60_000);
  it("redacts tool stderr and kills a hanging tool at the timeout", async () => {
    const script = path.join(directory, "tool.cjs");
    await writeFile(
      script,
      "console.error(process.env.PGPASSWORD); setInterval(() => {}, 1000)"
    );
    vi.mocked(spawn).mockClear();
    await expect(
      createPostgresBackup({
        databaseUrl,
        policy,
        outputPath: path.join(directory, "timeout"),
        tools: { pgDump: { command: process.execPath, args: [script] } },
        timeoutMs: 500,
      })
    ).rejects.toThrow("tool timed out");
    // ChildProcess records spawn/exit independently of whether the child got
    // CPU time to execute its script before the deadline.
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.calls[0]![1]).toEqual([script, "--version"]);
    const child = vi.mocked(spawn).mock.results[0]!.value;
    expect(child.signalCode).toBe("SIGKILL");
    await expect(
      createPostgresBackup({
        databaseUrl: "postgres://user:secret%20credential@127.0.0.1:1/db",
        policy: {
          kind: "dedicated-owned",
          database: "db",
          owner: "user",
          host: "127.0.0.1",
          port: 1,
        },
        outputPath: path.join(directory, "no-connect"),
        timeoutMs: 500,
      })
    ).rejects.toThrow(/^PostgreSQL recovery: operation failed$/);
  });
});
