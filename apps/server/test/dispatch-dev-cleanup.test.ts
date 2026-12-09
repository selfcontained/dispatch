import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const bin = path.resolve(import.meta.dirname, "../../../bin/dispatch-dev");
const dirs: string[] = [];
const states: string[] = [];
afterEach(() => {
  for (const file of states.splice(0)) rmSync(file, { force: true });
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function fixture(docker?: string) {
  const dir = mkdtempSync("/tmp/dispatch-cleanup-regression-");
  dirs.push(dir);
  const tools = path.join(dir, "bin");
  mkdirSync(tools);
  // Deliberately omit Node, pnpm, and real Docker from the service PATH.
  for (const name of ["bash", "dirname", "mkdir", "rm"]) {
    const resolved = spawnSync("/bin/sh", ["-c", `command -v ${name}`], {
      encoding: "utf8",
    }).stdout.trim();
    symlinkSync(resolved, path.join(tools, name));
  }
  if (docker)
    writeFileSync(path.join(tools, "docker"), `#!/bin/bash\n${docker}\n`, {
      mode: 0o755,
    });
  const suffix = path.basename(dir).toLowerCase();
  const state = `/tmp/dispatch-dev-${suffix}.env`;
  states.push(state);
  writeFileSync(
    state,
    `DEV_SUFFIX=${suffix}\nDEV_COMPOSE_PROJECT=dispatch-dev-${suffix}\nDEV_NO_DB=0\n`
  );
  const project = `dispatch-dev-${suffix}`;
  const volume = `${project}_db-data`;
  const volumeFile = path.join(dir, "volume");
  const callsFile = path.join(dir, "docker-calls");
  writeFileSync(volumeFile, "");
  const run = (
    wipe = false,
    target = suffix,
    extraEnv: Record<string, string> = {}
  ) =>
    spawnSync(
      "/bin/bash",
      [bin, "down", "--suffix", target, ...(wipe ? ["--wipe"] : [])],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: tools,
          FIXTURE_PROJECT: project,
          FIXTURE_VOLUME: volume,
          FIXTURE_VOLUME_FILE: volumeFile,
          FIXTURE_CALLS: callsFile,
          ...extraEnv,
        },
      }
    );
  const readCalls = () =>
    existsSync(callsFile)
      ? readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean)
      : [];
  return { dir, project, run, state, volume, volumeFile, readCalls };
}

// Model Docker's ownership metadata and refusal to delete referenced data.
// `sleep` is absent from PATH, so passing tests also prove no sleep loop runs.
const ownedDocker = `
printf '%s\\n' "$*" >> "$FIXTURE_CALLS"
case "$1 $2" in
  'compose version') exit 0 ;;
  "compose -f")
    [ "$5" = "$FIXTURE_PROJECT" ] && [ "$6" = down ] && [ "$#" = 6 ] || exit 42
    if [ -n "\${FIXTURE_ON_COMPOSE_DOWN:-}" ]; then
      eval "$FIXTURE_ON_COMPOSE_DOWN"
    fi
    ;;
  'ps -aq')
    [ "$3" = '--no-trunc' ] && [ "$4" = '--filter' ] && [ "$5" = "volume=$FIXTURE_VOLUME" ] && [ "$#" = 5 ] || exit 42
    if [ -n "\${FIXTURE_PS_CID:-}" ] && [ -f "\${FIXTURE_PS_FILE:-/nonexistent}" ]; then
      printf '%s\\n' "$FIXTURE_PS_CID"
    fi
    ;;
  'container inspect')
    [ "$#" = 5 ] && [ "$3" = '--format' ] || exit 42
    if [ -n "\${FIXTURE_INSPECT_FILE:-}" ] && [ -f "$FIXTURE_INSPECT_FILE" ]; then
      IFS= read -r inspect_out < "$FIXTURE_INSPECT_FILE"
      printf '%s\\n' "$inspect_out"
    else
      echo "Error response from daemon: No such container: $5" >&2
      exit 1
    fi
    ;;
  'events --since')
    [ "$3" = '60s' ] || exit 42
    case " $* " in
      *" --filter type=container "*"--filter container=\${FIXTURE_EVENT_CID:-} "*"--filter event=destroy "*)
        if [ -n "\${FIXTURE_ON_DESTROY_WAIT:-}" ]; then
          eval "$FIXTURE_ON_DESTROY_WAIT"
        fi
        if [ "\${FIXTURE_OMIT_DESTROY_EVENT:-0}" != "1" ]; then
          printf 'destroy\\n'
        fi
        ;;
      *) exit 42 ;;
    esac
    ;;
  'volume ls')
    printf '%s\\n' "$FIXTURE_VOLUME-neighbor"
    if [ -f "$FIXTURE_VOLUME_FILE" ]; then printf '%s\\n' "$FIXTURE_VOLUME"; fi
    ;;
  'volume inspect')
    [ "$5" = "$FIXTURE_VOLUME" ] || exit 42
    printf '%s db-data\\n' "$FIXTURE_PROJECT"
    ;;
  'volume rm')
    [ "$3" = "$FIXTURE_VOLUME" ] && [ "$#" = 3 ] || exit 42
    if [ -s "$FIXTURE_VOLUME_FILE" ]; then
      IFS= read -r holder < "$FIXTURE_VOLUME_FILE"
      if [ "$holder" = "referenced" ]; then
        echo 'volume is in use' >&2
      else
        echo "Error response from daemon: remove $FIXTURE_VOLUME: volume is in use - [$holder]" >&2
      fi
      exit 1
    fi
    rm "$FIXTURE_VOLUME_FILE"
    ;;
  *) exit 42 ;;
esac
`;

describe("dev teardown from a minimal service environment", () => {
  it("removes a database without requiring Node or pnpm", () => {
    const { run, state, volume, volumeFile } = fixture(ownedDocker);
    const result = run(true);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Removed database volume '${volume}'`);
    expect(existsSync(volumeFile)).toBe(false);
    expect(existsSync(state)).toBe(false);
  });
  it("keeps the database on stop, then wipes only the exact volume without state", () => {
    const { run, state, volumeFile } = fixture(ownedDocker);
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("data kept");
    expect(existsSync(state)).toBe(false);
    expect(existsSync(volumeFile)).toBe(true);

    expect(run(true).stdout).toContain("Removed database volume");
    expect(existsSync(volumeFile)).toBe(false);
    const repeat = run(true);
    expect(repeat.status).toBe(0);
    expect(repeat.stdout).toContain("No database volume found");
  });

  it("rejects an invalid or missing target before touching the stack", () => {
    const { run, state, volumeFile } = fixture(ownedDocker);
    expect(run(true, "../unrelated").stderr).toContain("Invalid stack suffix");
    expect(run(true, "").stderr).toContain("--suffix requires a stack name");
    expect(existsSync(state)).toBe(true);
    expect(existsSync(volumeFile)).toBe(true);
  });

  it("preserves a volume with ambiguous ownership", () => {
    const { run, state, volumeFile } = fixture(
      ownedDocker.replace("%s db-data", "%s unrelated")
    );
    const result = run(true);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ownership labels did not match");
    expect(existsSync(state)).toBe(true);
    expect(existsSync(volumeFile)).toBe(true);
  });

  it("preserves an in-use volume and can retry after the reference is gone", () => {
    const { run, state, volumeFile } = fixture(ownedDocker);
    writeFileSync(volumeFile, "referenced");
    const failed = run(true);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("volume is in use");
    expect(failed.stderr).toContain("retry down --wipe");
    expect(existsSync(state)).toBe(false);
    expect(existsSync(volumeFile)).toBe(true);

    writeFileSync(volumeFile, "");
    expect(run(true).status).toBe(0);
    expect(existsSync(volumeFile)).toBe(false);
  });

  it("preserves tracking state when Docker is unavailable", () => {
    const { run, state } = fixture();
    const before = readFileSync(state, "utf8");
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Docker Compose is unavailable");
    expect(readFileSync(state, "utf8")).toBe(before);
  });
  it("preserves state and exposes Docker teardown errors", () => {
    const { run, state } = fixture(
      'if [ "$2" = version ]; then exit 0; fi\necho "daemon unavailable" >&2\nexit 1'
    );
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("daemon unavailable");
    expect(result.stderr).toContain("retained state");
    expect(existsSync(state)).toBe(true);
    expect(result.stdout).not.toContain("Removed database container");
  });

  it("waits on Docker's destroy signal when compose down returns while the container is still removing", () => {
    const { dir, project, run, state, volume, volumeFile, readCalls } =
      fixture(ownedDocker);
    const cid =
      "9282376e1234567890abcdef1234567890abcdef1234567890abcdef12345678";
    const psFile = path.join(dir, "ps-present");
    const inspectFile = path.join(dir, "inspect-state");
    writeFileSync(psFile, "");
    writeFileSync(inspectFile, `removing ${project}\n`);
    writeFileSync(volumeFile, `${cid}\n`);

    const result = run(true, undefined, {
      FIXTURE_PS_CID: cid,
      FIXTURE_PS_FILE: psFile,
      FIXTURE_INSPECT_FILE: inspectFile,
      FIXTURE_EVENT_CID: cid,
      // Release the volume only when the script subscribes to Docker's destroy event.
      FIXTURE_ON_DESTROY_WAIT: `: > "$FIXTURE_VOLUME_FILE"; rm -f "${psFile}"`,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Removed database volume '${volume}'`);
    expect(existsSync(volumeFile)).toBe(false);
    expect(existsSync(state)).toBe(false);
    const calls = readCalls();
    const downIndex = calls.findIndex((line) => line.includes(" down"));
    const eventsIndex = calls.findIndex((line) =>
      line.includes(
        `events --since 60s --filter type=container --filter container=${cid} --filter event=destroy`
      )
    );
    const rmIndex = calls.findIndex((line) => line === `volume rm ${volume}`);
    expect(downIndex).toBeGreaterThanOrEqual(0);
    expect(eventsIndex).toBeGreaterThan(downIndex);
    expect(rmIndex).toBeGreaterThan(eventsIndex);
    expect(calls.filter((line) => line.startsWith("volume rm "))).toEqual([
      `volume rm ${volume}`,
    ]);
  });

  it("proceeds immediately when re-check finds the container already gone", () => {
    const { dir, run, state, volume, volumeFile, readCalls } =
      fixture(ownedDocker);
    const cid =
      "9282376e55556666777788889999000011112222333344445555666677778888";
    const psFile = path.join(dir, "ps-present");
    writeFileSync(psFile, "");
    // Listed by `docker ps` snapshot, but already gone when inspected and no live event arrives.
    rmSync(state);

    const result = run(true, undefined, {
      FIXTURE_PS_CID: cid,
      FIXTURE_PS_FILE: psFile,
      FIXTURE_EVENT_CID: cid,
      FIXTURE_OMIT_DESTROY_EVENT: "1",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Removed database volume '${volume}'`);
    expect(existsSync(volumeFile)).toBe(false);
    expect(readCalls().filter((line) => line.startsWith("volume rm "))).toEqual(
      [`volume rm ${volume}`]
    );
  });

  it("fails cleanly and keeps the volume when a stuck container exceeds the wait budget", () => {
    const { dir, project, run, state, volumeFile, readCalls } =
      fixture(ownedDocker);
    const cid =
      "9282376e0000111122223333444455556666777788889999aaaabbbbccccdddd";
    const psFile = path.join(dir, "ps-present");
    const inspectFile = path.join(dir, "inspect-state");
    writeFileSync(psFile, "");
    writeFileSync(inspectFile, `removing ${project}\n`);
    writeFileSync(volumeFile, `${cid}\n`);
    rmSync(state);

    const result = run(true, undefined, {
      DISPATCH_DEV_WIPE_WAIT_SECONDS: "2",
      FIXTURE_PS_CID: cid,
      FIXTURE_PS_FILE: psFile,
      FIXTURE_INSPECT_FILE: inspectFile,
      FIXTURE_EVENT_CID: cid,
      FIXTURE_OMIT_DESTROY_EVENT: "1",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(cid);
    expect(result.stderr).toContain("retry down --wipe");
    expect(existsSync(volumeFile)).toBe(true);
    const calls = readCalls();
    expect(calls.filter((line) => line.startsWith("events "))).toHaveLength(1);
    expect(calls.some((line) => line.startsWith("volume rm "))).toBe(false);
  });

  it("still removes the volume when compose down finishes after the wait budget is spent", () => {
    const { dir, project, run, state, volume, volumeFile, readCalls } =
      fixture(ownedDocker);
    const cid =
      "9282376e7777888899990000111122223333444455556666777788889999aaaa";
    const psFile = path.join(dir, "ps-present");
    const inspectFile = path.join(dir, "inspect-state");
    writeFileSync(psFile, "");
    writeFileSync(inspectFile, `running ${project}\n`);
    writeFileSync(volumeFile, `${cid}\n`);
    rmSync(state);

    const result = run(true, undefined, {
      // Simulate the shared wait budget already being spent when compose down finishes.
      DISPATCH_DEV_WIPE_WAIT_SECONDS: "0",
      FIXTURE_PS_CID: cid,
      FIXTURE_PS_FILE: psFile,
      FIXTURE_INSPECT_FILE: inspectFile,
      FIXTURE_ON_COMPOSE_DOWN: `: > "$FIXTURE_VOLUME_FILE"; rm -f "${psFile}" "${inspectFile}"`,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Removed database volume '${volume}'`);
    expect(existsSync(volumeFile)).toBe(false);
    const calls = readCalls();
    expect(calls.some((line) => line.includes(`-p ${project} down`))).toBe(
      true
    );
    expect(calls.some((line) => line.startsWith("events "))).toBe(false);
    expect(calls.filter((line) => line.startsWith("volume rm "))).toEqual([
      `volume rm ${volume}`,
    ]);
  });

  it("waits on Docker's destroy signal when volume rm races with a container omitted from docker ps", () => {
    const { dir, project, run, state, volume, volumeFile, readCalls } =
      fixture(ownedDocker);
    const cid =
      "9282376e99990000111122223333444455556666777788889999aaaabbbbcccc";
    const inspectFile = path.join(dir, "inspect-state");
    writeFileSync(inspectFile, `removing ${project}\n`);
    writeFileSync(volumeFile, `${cid}\n`);

    // Simulate the archive sequence: `stop` hook already ran `down` and removed state,
    // `docker ps` no longer lists the container, yet the first `volume rm` sees it in use.
    rmSync(state);
    const result = run(true, undefined, {
      FIXTURE_INSPECT_FILE: inspectFile,
      FIXTURE_EVENT_CID: cid,
      FIXTURE_ON_DESTROY_WAIT: `: > "$FIXTURE_VOLUME_FILE"`,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Removed database volume '${volume}'`);
    expect(existsSync(volumeFile)).toBe(false);
    const calls = readCalls();
    const rmCalls = calls.filter((line) => line === `volume rm ${volume}`);
    expect(rmCalls).toHaveLength(2);
    expect(
      calls.some((line) =>
        line.includes(
          `events --since 60s --filter type=container --filter container=${cid} --filter event=destroy`
        )
      )
    ).toBe(true);
  });

  it("tears down a lingering owned project container before wiping when state is absent", () => {
    const { dir, project, run, state, volume, volumeFile, readCalls } =
      fixture(ownedDocker);
    const cid =
      "9282376eaaaa1111bbbb2222cccc3333dddd4444eeee5555ffff666677778888";
    const psFile = path.join(dir, "ps-present");
    const inspectFile = path.join(dir, "inspect-state");
    writeFileSync(psFile, "");
    writeFileSync(inspectFile, `running ${project}\n`);
    writeFileSync(volumeFile, `${cid}\n`);
    rmSync(state);

    const result = run(true, undefined, {
      FIXTURE_PS_CID: cid,
      FIXTURE_PS_FILE: psFile,
      FIXTURE_INSPECT_FILE: inspectFile,
      FIXTURE_EVENT_CID: cid,
      // `compose down` leaves the container transitioning through `removing`.
      FIXTURE_ON_COMPOSE_DOWN: `printf 'removing %s\\n' "$FIXTURE_PROJECT" > "${inspectFile}"`,
      FIXTURE_ON_DESTROY_WAIT: `: > "$FIXTURE_VOLUME_FILE"; rm -f "${psFile}"`,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Removed database volume '${volume}'`);
    expect(existsSync(volumeFile)).toBe(false);
    const calls = readCalls();
    expect(calls.some((line) => line.includes(`-p ${project} down`))).toBe(
      true
    );
    expect(
      calls.some((line) =>
        line.includes(
          `events --since 60s --filter type=container --filter container=${cid} --filter event=destroy`
        )
      )
    ).toBe(true);
  });

  it("does not touch or wait on an unrelated stopped container holding the volume and names it", () => {
    const { dir, run, state, volumeFile, readCalls } = fixture(ownedDocker);
    const otherCid =
      "deadbeef1234567890abcdef1234567890abcdef1234567890abcdef12345678";
    const psFile = path.join(dir, "ps-present");
    const inspectFile = path.join(dir, "inspect-state");
    writeFileSync(psFile, "");
    writeFileSync(inspectFile, "exited other-project\n");
    writeFileSync(volumeFile, `${otherCid}\n`);
    rmSync(state);

    const result = run(true, undefined, {
      FIXTURE_PS_CID: otherCid,
      FIXTURE_PS_FILE: psFile,
      FIXTURE_INSPECT_FILE: inspectFile,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`unrelated container '${otherCid}'`);
    expect(result.stderr).toContain("volume is in use");
    expect(result.stderr).toContain("retry down --wipe");
    expect(existsSync(volumeFile)).toBe(true);
    const calls = readCalls();
    expect(calls.some((line) => line.startsWith("events "))).toBe(false);
    expect(calls.some((line) => line.includes(" down"))).toBe(false);
    expect(calls.some((line) => line.startsWith("volume rm "))).toBe(false);
  });
});
