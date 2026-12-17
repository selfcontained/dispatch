import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listenerCovers,
  parseFdListing,
  parseNetTable,
  procOwnership,
  procStat,
} from "../src/core/ports/ownership.js";

const linux = process.platform === "linux";
const MARKER = `RUNNER_OWNED_${"a".repeat(32)}=1`;
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** A listener in a separate process, optionally behind a shell parent. */
async function listener(
  host: string,
  options: { shell?: boolean; marker?: string } = {}
) {
  const script = `require("net").createServer((s) => s.on("data", (d) => s.write(d))).listen(0, ${JSON.stringify(host)}, function () { console.log(this.address().port) })`;
  const env = {
    PATH: process.env.PATH,
    ...(options.marker && { [options.marker.split("=")[0]!]: "1" }),
  };
  const child = options.shell
    ? spawn("/bin/sh", ["-c", `"${process.execPath}" -e '${script}'; :`], {
        env,
      })
    : spawn(process.execPath, ["-e", script], { env });
  children.push(child);
  const line = await new Promise<string>((resolve, reject) => {
    child.once("error", reject);
    createInterface({ input: child.stdout! }).once("line", resolve);
  });
  return { child, port: Number(line) };
}

describe("parseNetTable", () => {
  it("decodes little-endian IPv4 and IPv6 addresses, ports, states and inodes", () => {
    const v4 = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0 100 0 0 10 0",
      "   1: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 4343 1 0 20 4 30 10 -1",
    ].join("\n");
    expect(parseNetTable(v4, false)).toEqual([
      {
        local: { address: "127.0.0.1", port: 8080 },
        remote: { address: "0.0.0.0", port: 0 },
        state: "0A",
        inode: 4242,
      },
      {
        local: { address: "127.0.0.1", port: 8080 },
        remote: { address: "127.0.0.1", port: 50000 },
        state: "01",
        inode: 4343,
      },
    ]);
    const v6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 77 1 0 100 0 0 10 0",
      "   1: 0000000000000000FFFF00000100007F:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 78 1 0 100 0 0 10 0",
      "   2: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 79 1 0 100 0 0 10 0",
    ].join("\n");
    expect(parseNetTable(v6, true).map((row) => row.local.address)).toEqual([
      "::1",
      "::ffff:127.0.0.1",
      "::",
    ]);
  });

  it("matches wildcard listeners to the family they accept", () => {
    expect(listenerCovers("0.0.0.0", "127.0.0.1")).toBe(true);
    expect(listenerCovers("0.0.0.0", "::1")).toBe(false);
    expect(listenerCovers("::", "127.0.0.1")).toBe(true);
    expect(listenerCovers("::ffff:127.0.0.1", "127.0.0.1")).toBe(true);
    expect(listenerCovers("127.0.0.2", "127.0.0.1")).toBe(false);
  });
});

describe("reading /proc as the workload", () => {
  it("parses ls -l fd listings with and without directory headers", () => {
    const one = parseFdListing(
      "total 0\nlrwx------ 1 u u 64 Dec 16 17:00 3 -> socket:[4242]\n",
      ["/proc/12/fd"]
    );
    expect([...one]).toEqual([[12, ["socket:[4242]"]]]);
    const many = parseFdListing(
      [
        "/proc/12/fd:",
        "lr-x------ 1 u u 64 Dec 16 17:00 0 -> /dev/null",
        "",
        "/proc/13/fd:",
        "lrwx------ 1 u u 64 Dec 16 17:00 5 -> socket:[99]",
      ].join("\n"),
      ["/proc/12/fd", "/proc/13/fd"]
    );
    expect([...many]).toEqual([[13, ["socket:[99]"]]]);
  });

  // Root without CAP_SYS_PTRACE gets EACCES on another UID's fd links (and,
  // outside a container, the directory) and environ. Mode 000 denies the
  // directory on a fake /proc; mode 444 lists it but denies its links.
  const canDeny = linux && process.getuid?.() !== 0;
  it.runIf(canDeny).each([
    ["the fd directory", 0o000],
    ["only the fd links", 0o444],
  ])(
    "finds listeners and markers when root cannot read %s",
    async (_shape, fdMode) => {
      const root = mkdtempSync(join(tmpdir(), "fake-proc-"));
      try {
        mkdirSync(join(root, "net"));
        writeFileSync(
          join(root, "net/tcp"),
          [
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
            "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0 100 0 0 10 0",
          ].join("\n")
        );
        const pid = join(root, "77");
        mkdirSync(join(pid, "fd"), { recursive: true });
        symlinkSync("socket:[4242]", join(pid, "fd", "3"));
        const fields = ["S", "1", ...Array(17).fill("0"), "555"];
        writeFileSync(join(pid, "stat"), `77 (node) ${fields.join(" ")}`);
        writeFileSync(join(pid, "environ"), "A=1\0RUNNER_OWNED_x=1\0");
        chmodSync(join(pid, "fd"), fdMode);
        chmodSync(join(pid, "environ"), 0o000);
        const calls: string[][] = [];
        const ownership = procOwnership(root, {
          uid: process.getuid!(),
          async run(bin, args) {
            calls.push([bin, ...args]);
            if (bin === "/bin/ls")
              return "total 0\nlrwx------ 1 u u 64 Dec 16 17:00 3 -> socket:[4242]\n";
            return "A=1\0RUNNER_OWNED_x=1\0";
          },
        });
        const found = await ownership.listeners("127.0.0.1", 8080);
        expect(found).toEqual([{ pid: 77, startTime: "555" }]);
        expect(
          await ownership.inSession(found![0]!, {
            roots: [],
            marker: "RUNNER_OWNED_x=1",
          })
        ).toBe(true);
        expect(calls.map(([bin]) => bin)).toEqual(["/bin/ls", "/bin/cat"]);
        // A failed workload read (timeout, output cap) is unreadable, not empty.
        const failing = procOwnership(root, {
          uid: process.getuid!(),
          run: async () => {
            throw Object.assign(new Error("maxBuffer"), {
              code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            });
          },
        });
        expect(await failing.listeners("127.0.0.1", 8080)).toBeNull();
        expect(
          await failing.listeners("127.0.0.1", 8080, {
            pid: 77,
            startTime: "555",
          })
        ).toBeNull();
        chmodSync(join(pid, "fd"), 0o755);
        chmodSync(join(pid, "environ"), 0o644);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});

describe.runIf(linux)("a likely holder", () => {
  it("answers with just that process, and scans everyone otherwise", async () => {
    const root = mkdtempSync(join(tmpdir(), "fake-proc-"));
    try {
      mkdirSync(join(root, "net"));
      writeFileSync(
        join(root, "net/tcp"),
        [
          "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
          "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0 100 0 0 10 0",
        ].join("\n")
      );
      const fields = (start: string) =>
        ["S", "1", ...Array(17).fill("0"), start].join(" ");
      for (const [pid, link] of [
        ["77", "socket:[4242]"],
        ["78", "socket:[4242]"],
        ["79", "socket:[1]"],
      ] as const) {
        mkdirSync(join(root, pid, "fd"), { recursive: true });
        symlinkSync(link, join(root, pid, "fd", "3"));
        writeFileSync(join(root, pid, "stat"), `${pid} (node) ${fields("5")}`);
      }
      const ownership = procOwnership(root);
      const all = [
        { pid: 77, startTime: "5" },
        { pid: 78, startTime: "5" },
      ];
      expect(await ownership.listeners("127.0.0.1", 8080)).toEqual(all);
      expect(
        await ownership.listeners("127.0.0.1", 8080, {
          pid: 78,
          startTime: "5",
        })
      ).toEqual([{ pid: 78, startTime: "5" }]);
      // A recycled pid or a process that does not hold it gets the full scan.
      expect(
        await ownership.listeners("127.0.0.1", 8080, {
          pid: 78,
          startTime: "4",
        })
      ).toEqual(all);
      expect(
        await ownership.listeners("127.0.0.1", 8080, {
          pid: 79,
          startTime: "5",
        })
      ).toEqual(all);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.runIf(linux)("Linux /proc ownership", () => {
  const ownership = procOwnership();

  it("finds the listening process with its start time", async () => {
    const { child, port } = await listener("127.0.0.1");
    const leases = await ownership.listeners("127.0.0.1", port);
    const stat = await procStat(child.pid!);
    expect(leases).toEqual([{ pid: child.pid, startTime: stat!.startTime }]);
    expect(await ownership.listeners("127.0.0.1", 1)).toEqual([]);
  });

  it("finds a wildcard and an IPv6 loopback listener", async () => {
    const any = await listener("0.0.0.0");
    expect(
      (await ownership.listeners("127.0.0.1", any.port))?.map((l) => l.pid)
    ).toEqual([any.child.pid]);
    const v6 = await listener("::1");
    expect(
      (await ownership.listeners("::1", v6.port))?.map((l) => l.pid)
    ).toEqual([v6.child.pid]);
    expect(await ownership.listeners("127.0.0.1", v6.port)).toEqual([]);
  });

  it("decides session membership by ancestry, marker and exact start time", async () => {
    const direct = await listener("127.0.0.1", { marker: MARKER });
    const [lease] = (await ownership.listeners("127.0.0.1", direct.port))!;
    expect(
      await ownership.inSession(lease!, { roots: [direct.child.pid!] })
    ).toBe(true);
    expect(await ownership.inSession(lease!, { roots: [2 ** 22 + 7] })).toBe(
      false
    );
    expect(
      await ownership.inSession(lease!, { roots: [], marker: MARKER })
    ).toBe(true);
    expect(
      await ownership.inSession(lease!, {
        roots: [],
        marker: `RUNNER_OWNED_${"b".repeat(32)}=1`,
      })
    ).toBe(false);
    // A recycled pid has another start time.
    expect(
      await ownership.inSession(
        { pid: lease!.pid, startTime: "1" },
        { roots: [direct.child.pid!] }
      )
    ).toBe(false);
    // A grandchild of the session's root belongs to it.
    const nested = await listener("127.0.0.1", { shell: true });
    const [grandchild] = (await ownership.listeners("127.0.0.1", nested.port))!;
    expect(grandchild!.pid).not.toBe(nested.child.pid);
    expect(
      await ownership.inSession(grandchild!, { roots: [nested.child.pid!] })
    ).toBe(true);
    expect(
      await ownership.inSession(grandchild!, { roots: [direct.child.pid!] })
    ).toBe(false);
  });

  it("identifies the accepted peer of a connected socket", async () => {
    const { child, port } = await listener("127.0.0.1");
    const socket = connect(port, "127.0.0.1");
    await new Promise((resolve) => socket.once("connect", resolve));
    socket.on("error", () => {});
    const tuple = {
      localAddress: socket.localAddress!,
      localPort: socket.localPort!,
      remoteAddress: socket.remoteAddress!,
      remotePort: socket.remotePort!,
    };
    let peers = await ownership.peers(tuple);
    for (let i = 0; i < 50 && !peers?.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      peers = await ownership.peers(tuple);
    }
    expect(peers?.map((peer) => peer.pid)).toEqual([child.pid]);
    socket.destroy();
  });
});
