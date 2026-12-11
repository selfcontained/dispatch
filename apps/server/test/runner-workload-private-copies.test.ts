import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  BINARY_BYTES,
  JPEG_BYTES,
  MP4_BYTES,
  PDF_BYTES,
  PNG_BYTES,
} from "./helpers/file-bytes.js";
import * as controllerErrors from "../src/shared/lib/error-message.js";
import * as runnerErrors from "@dispatch/runner-utils/shared/lib/error-message";
import * as controllerVersions from "../src/shared/lib/compare-semver.js";
import { compareLooseVersions as runnerCompare } from "@dispatch/runner-protocol/version-order";
const runnerVersions = { compareSemver: runnerCompare };
import * as controllerPaths from "../src/shared/lib/resolve-tilde.js";
import * as runnerPaths from "@dispatch/runner-utils/shared/lib/resolve-tilde";
import * as controllerCommands from "../src/shared/lib/run-command.js";
import { createCommandRunner } from "@dispatch/runner-utils/shared/lib/run-command";
const processMock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn: processMock.spawn,
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  processMock.spawn.mockReset();
});
const runnerCommands = { runCommand: createCommandRunner(true) };
import * as controllerTools from "../src/shared/lib/tool-environment.js";
import * as runnerTools from "@dispatch/runner-utils/shared/lib/tool-environment";
import * as controllerEnv from "../src/shared/process/child-environment.js";
import * as runnerEnv from "@dispatch/runner-utils/shared/process/child-environment";
import * as controllerOwned from "../src/shared/process/owned-processes.js";
import * as runnerOwned from "@dispatch/runner-utils/shared/process/owned-processes";
import * as controllerIcons from "../src/shared/icon-scan.js";
import * as runnerIcons from "@dispatch/runner-utils/shared/icon-scan";
import * as controllerDimensions from "../src/files/image-dimensions.js";
import * as runnerDimensions from "@dispatch/runner-utils/files/image-dimensions";
import * as controllerTypes from "../src/files/file-type.js";
import * as runnerTypes from "@dispatch/runner-utils/files/file-type";
import * as controllerExtensions from "../src/shared/file-types.js";
import * as runnerExtensions from "@dispatch/runner-utils/shared/file-types";
import * as controllerMedia from "../../../packages/shared/src/chat-types.js";
import * as runnerMedia from "@dispatch/runner-utils/shared/file-media";
import * as controllerFiles from "../src/files/open-workspace-file.js";
import * as runnerFiles from "@dispatch/runner-utils/files/open-workspace-file";

let root: string;
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "workload-copies-")));
  await mkdir(path.join(root, "dir"));
  await writeFile(path.join(root, "dir", "sample"), "example");
  await symlink("dir", path.join(root, "link"));
  await symlink("dir/sample", path.join(root, "file-link"));
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

it("formats the same errors, version comparisons and configured paths", () => {
  for (const value of [new Error("sample"), "", null, 0, { reason: "failure" }])
    expect(runnerErrors.errorMessage(value)).toBe(
      controllerErrors.errorMessage(value)
    );
  for (const a of ["0", "1.2", "1.02.3", "v2.0.0", "1.2.3-beta.1", "unknown"])
    for (const b of ["1.2.3", "2", a])
      expect(runnerVersions.compareSemver(a, b)).toBe(
        controllerVersions.compareSemver(a, b)
      );
  for (const value of ["", "~", "~/folder", "~other", "./relative", root]) {
    expect(runnerPaths.resolveTilde(value)).toBe(
      controllerPaths.resolveTilde(value)
    );
    expect(runnerPaths.resolveConfiguredPath(value)).toBe(
      controllerPaths.resolveConfiguredPath(value)
    );
  }
});

it("filters inherited configuration and orders tool search directories identically", async () => {
  const fixture = {
    HOME: root,
    PATH: [root, "/usr/local/bin", root].join(path.delimiter),
    DISPATCH_AGENT_ID: "old",
    RUNNER_OWNED_0123456789abcdef0123456789abcdef: "1",
    DATABASE_URL: "sample",
    PGPORT: "sample",
    TLS_TEST: "sample",
    KEEP: "yes",
    MISSING: undefined,
  };
  for (const versions of [[], ["v9", "v20"]]) {
    for (const v of versions)
      await mkdir(path.join(root, ".nvm/versions/node", v), {
        recursive: true,
      });
    expect(runnerEnv.childProcessEnv(fixture)).toEqual(
      controllerEnv.childProcessEnv(fixture)
    );
    expect(runnerTools.defaultSearchDirs(root)).toEqual(
      controllerTools.defaultSearchDirs(root)
    );
    expect(runnerTools.withToolSearchPath(fixture)).toEqual(
      controllerTools.withToolSearchPath(fixture)
    );
    expect(runnerTools.repoCommandEnvironment(fixture)).toEqual(
      controllerTools.repoCommandEnvironment(fixture)
    );
  }
});

async function outcome<T>(action: () => Promise<T> | T) {
  try {
    return { value: await action() };
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    return { code: e.code, message: e.message };
  }
}
it("returns matching process output, exit failures and timeout errors", async () => {
  vi.useFakeTimers();
  const run = async (fn: typeof controllerCommands.runCommand) => {
    let timeout = false;
    const children: Array<{
      kill: ReturnType<typeof vi.fn>;
      stdout: PassThrough;
      stderr: PassThrough;
      emit: EventEmitter["emit"];
    }> = [];
    processMock.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      });
      children.push(child);
      if (!timeout)
        queueMicrotask(() => {
          child.stdout.write(" sample ");
          child.stderr.write("diagnostic");
          child.emit("close", 3, null);
        });
      return child;
    });
    try {
      const opts = { cwd: root, env: { SAMPLE: "sample" } };
      const accepted = await outcome(() =>
        fn("fixture", ["result"], {
          ...opts,
          allowedExitCodes: [3],
          trimOutput: false,
        })
      );
      const rejected = await outcome(() => fn("fixture", ["result"], opts));
      timeout = true;
      const pending = outcome(() =>
        fn("fixture", ["timeout"], { timeoutMs: 40 })
      );
      await vi.advanceTimersByTimeAsync(40);
      const expired = await pending;
      expect(children[2]!.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
      children[2]!.emit("close", 1, "SIGTERM");
      await vi.advanceTimersByTimeAsync(5000);
      return [accepted, rejected, expired];
    } finally {
      for (const child of children) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
    }
  };
  expect(await run(runnerCommands.runCommand)).toEqual(
    await run(controllerCommands.runCommand)
  );
});

it("creates the same unguessable ownership capability without inheriting an old marker", () => {
  for (const impl of [runnerOwned, controllerOwned]) {
    const { env, marker } = impl.ownedEnvironment({ KEEP: "yes" });
    expect(marker).toMatch(/^RUNNER_OWNED_[a-f0-9]{32}=1$/);
    expect(env).toEqual({ KEEP: "yes", [marker.split("=")[0]]: "1" });
  }
});

it("uses the same icon lookup order, skips hidden directories and handles unreadable trees", async () => {
  for (const conventional of [true, false]) {
    async function scan(fn: typeof controllerIcons.detectIconFrom) {
      const calls: string[] = [];
      const found = await fn({
        async isFile(rel) {
          calls.push(rel);
          return conventional && rel === ".dispatch/logo.png";
        },
        async list(rel) {
          calls.push(rel);
          if (rel === "")
            return [
              { name: "assets", kind: "directory" },
              { name: ".hidden", kind: "directory" },
              { name: "logo.png", kind: "file" },
              { name: "missing", kind: "directory" },
            ];
          return rel === "assets"
            ? [{ name: "favicon.svg", kind: "file" }]
            : null;
        },
      });
      return { found, calls };
    }
    expect(await scan(runnerIcons.detectIconFrom)).toEqual(
      await scan(controllerIcons.detectIconFrom)
    );
  }
});
it("classifies the same filenames, MIME types, byte signatures and dimensions", () => {
  expect([...runnerExtensions.TEXT_EXTENSIONS]).toEqual([
    ...controllerExtensions.TEXT_EXTENSIONS,
  ]);
  for (const mime of [
    undefined,
    "",
    "text/plain",
    "image/svg+xml",
    "application/pdf",
    "video/mp4",
    "application/json",
    "application/octet-stream",
  ])
    expect(runnerMedia.fileMedia(mime)).toBe(controllerMedia.fileMedia(mime));
  for (const name of [
    "README",
    "file.TXT",
    "thing.svg",
    "file.png",
    "video.mp4",
    "unknown.zzz",
    ".env",
  ]) {
    expect(runnerExtensions.fileExtension(name)).toBe(
      controllerExtensions.fileExtension(name)
    );
    expect(runnerExtensions.isTextFile(name)).toBe(
      controllerExtensions.isTextFile(name)
    );
    expect(runnerTypes.claimedMimeType(name)).toBe(
      controllerTypes.claimedMimeType(name)
    );
    for (const bytes of [
      PNG_BYTES,
      JPEG_BYTES,
      MP4_BYTES,
      PDF_BYTES,
      BINARY_BYTES,
      Buffer.from("<svg/>"),
      Buffer.from("hello"),
      Buffer.from("47494638396103000200000000", "hex"),
      Buffer.alloc(0),
    ]) {
      expect(runnerTypes.detectFileType(bytes, name)).toEqual(
        controllerTypes.detectFileType(bytes, name)
      );
      for (const ignoreExifOrientation of [false, true])
        expect(
          runnerDimensions.imageDimensionsFromBuffer(bytes, {
            ignoreExifOrientation,
          })
        ).toEqual(
          controllerDimensions.imageDimensionsFromBuffer(bytes, {
            ignoreExifOrientation,
          })
        );
    }
  }
});

it("opens identical regular files and rejects the same symlinks and non-files", async () => {
  async function read(impl: typeof runnerFiles, segments: string[]) {
    const handle = await impl.openRegularFile(root, segments);
    try {
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  }
  for (const segments of [
    ["dir", "sample"],
    ["missing"],
    ["dir"],
    ["link", "sample"],
    ["file-link"],
  ])
    expect(await outcome(() => read(runnerFiles, segments))).toEqual(
      await outcome(() => read(controllerFiles, segments))
    );
});
it.runIf(process.platform === "linux")(
  "pins the same Linux directory components",
  async () => {
    async function inspect(impl: typeof runnerFiles, target: string) {
      const handle = await impl.openLinuxDirectory(path.join(root, target));
      try {
        const stat = await handle.stat();
        return [stat.dev, stat.ino, stat.isDirectory()];
      } finally {
        await handle.close();
      }
    }
    for (const target of ["dir", "link", "missing", "dir/sample"]) {
      const runner = await outcome(() => inspect(runnerFiles, target));
      const controller = await outcome(() => inspect(controllerFiles, target));
      // procfs paths in native error messages may use different temporary fd numbers.
      expect(
        JSON.stringify(runner).replace(/\/proc\/self\/fd\/\d+/g, "<fd>")
      ).toEqual(
        JSON.stringify(controller).replace(/\/proc\/self\/fd\/\d+/g, "<fd>")
      );
    }
  }
);
