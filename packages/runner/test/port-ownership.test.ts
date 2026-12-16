import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import {
  listenerCovers,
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
