import { describe, expect, it, vi } from "vitest";
import {
  sessionFromWire,
  pathFromWire,
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import {
  readSessionFileBlob,
  localSessionFiles,
  withSessionFiles,
  withSessionFileBlob,
  type SessionFileBlob,
  type SessionFileTransfer,
} from "../src/session-files.js";

const session = sessionFromWire("agt_files");
const base = {
  call: vi.fn(),
  open: vi.fn(),
  describe: vi.fn(),
} as unknown as Runner;
function file(): SessionFileBlob {
  return {
    path: "/tmp/source",
    purpose: "reference",
    digest: vi.fn(async () => "digest"),
    source: vi.fn(),
  };
}
const input = { session, name: "ref.txt", size: 0, digest: "" };

describe("session file routing", () => {
  it("shares reference delivery across adapters, retries failed puts, and namespaces sessions", async () => {
    const upload = vi
      .fn()
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValue({ path: pathFromWire("/stored") });
    const transfer: SessionFileTransfer = {
      copyReferences: true,
      scope: {},
      namespace: "runner",
      upload,
      download: vi.fn(),
    };
    const a = withSessionFiles(base, "agt_files", transfer);
    const b = withSessionFiles(base, "agt_files", transfer);
    await withSessionFileBlob(file(), async (blob) => {
      await expect(a.call("files.put", { ...input, blob })).rejects.toThrow(
        "lost"
      );
      const results = await Promise.all([
        a.call("files.put", { ...input, blob }),
        b.call("files.put", { ...input, blob }),
      ]);
      expect(results).toEqual([{ path: "/stored" }, { path: "/stored" }]);
      expect(upload).toHaveBeenCalledTimes(2);
      expect(upload.mock.calls[1][0].name).toBe("reference-digest.txt");
      const other = withSessionFiles(base, "agt_other", transfer);
      await other.call("files.put", {
        ...input,
        session: sessionFromWire("agt_other"),
        blob,
      });
      expect(upload).toHaveBeenCalledTimes(3);
    });
  });

  it("hands Local paths over without reading or hashing them", async () => {
    const local = file();
    const call = vi.fn(async () => ({ path: pathFromWire(local.path) }));
    const sendBlob = vi.fn(async () => {});
    const fallback = { put: vi.fn(), get: vi.fn() };
    const runner = withSessionFiles(
      base,
      "agt_files",
      localSessionFiles({
        peer: { call: call as Runner["call"], sendBlob },
        bound: async () => true,
        fallback,
        mayWrite: vi.fn(),
      })
    );
    await withSessionFileBlob(local, async (blob) => {
      expect(await runner.call("files.put", { ...input, blob })).toEqual({
        path: local.path,
      });
    });
    expect(local.source).not.toHaveBeenCalled();
    expect(local.digest).not.toHaveBeenCalled();
    expect(fallback.put).not.toHaveBeenCalled();
    expect(sendBlob).toHaveBeenCalledWith(expect.any(String), {
      path: local.path,
      inPlace: { mustExist: false },
    });
  });

  it("does not retry an uncertain Local mutation", async () => {
    const fallback = { put: vi.fn(), get: vi.fn() };
    const error = new RunnerCallError({
      code: "unknown_outcome",
      message: "Lost",
    });
    const transfer = localSessionFiles({
      peer: {
        call: vi.fn(async () => {
          throw error;
        }) as Runner["call"],
        sendBlob: vi.fn(async () => {}),
      },
      bound: async () => true,
      fallback,
      mayWrite: vi.fn(),
    });
    await expect(
      transfer.upload({ ...input, blob: "token" }, file())
    ).rejects.toBe(error);
    expect(fallback.put).not.toHaveBeenCalled();
  });

  it("reads Local bytes once in place without probing or calling a child", async () => {
    const bytes = Buffer.from("same buffer");
    const peer = { call: vi.fn(), getFile: vi.fn() };
    const bound = vi.fn();
    const get = vi.fn(async () => bytes);
    const transfer = localSessionFiles({
      peer,
      bound,
      fallback: { put: vi.fn(), get },
      mayWrite: vi.fn(),
    });
    const result = await transfer.download({ session, path: "../source" });
    expect("bytes" in result && result.bytes).toBe(bytes);
    expect(get).toHaveBeenCalledExactlyOnceWith("../source");
    expect(bound).not.toHaveBeenCalled();
    expect(peer.call).not.toHaveBeenCalled();
    expect(peer.getFile).not.toHaveBeenCalled();
    const error = Object.assign(new Error("native refusal"), {
      code: "EACCES",
      path: "../source",
    });
    get.mockRejectedValueOnce(error);
    await expect(
      transfer.download({ session, path: "../source" })
    ).rejects.toBe(error);
  });
  it("hands back an in-place get reference with real metadata before reading bytes", async () => {
    const bytes = Buffer.from("same buffer");
    const read = vi.fn(async () => bytes);
    const reference = vi.fn(async (path: string) => ({
      path,
      size: bytes.length,
      read,
    }));
    const get = vi.fn();
    const bound = vi.fn();
    const peer = { call: vi.fn(), getFile: vi.fn() };
    const runner = withSessionFiles(
      base,
      "agt_files",
      localSessionFiles({
        peer,
        bound,
        fallback: { put: vi.fn(), get, reference },
        mayWrite: vi.fn(),
      })
    );
    const reply = await runner.call("files.get", {
      session,
      path: "../source",
    });
    expect(reply).toMatchObject({
      name: "source",
      size: bytes.length,
      digest: "",
    });
    expect(read).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(peer.call).not.toHaveBeenCalled();
    expect(peer.getFile).not.toHaveBeenCalled();
    expect(await readSessionFileBlob(reply.blob)).toBe(bytes);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(readSessionFileBlob(reply.blob)).rejects.toMatchObject({
      code: "invalid",
    });
  });
});
