import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  SESSION_EVENTS_VERSION,
  RUNNER_UPDATE_CONTRACT_FLOOR,
  hostMessage,
  clientMessage,
  runnerError,
  upcallError,
  object,
  literal,
  string,
  surface,
} from "../src/contract/index.js";
import { parseUpdateServiceFrame, parseUpdateStatus } from "../src/update.js";
import { canonicalManifestBytes } from "../src/update-format.js";
import * as proof7 from "./fixtures/update-compatibility/retained-v1/contract-7/host.js";
import * as proof8 from "./fixtures/update-compatibility/retained-v1/contract-8/host.js";
import * as old7 from "./fixtures/update-compatibility/contract-7/update.js";
import * as old8 from "./fixtures/update-compatibility/contract-8/update.js";
import { canonicalManifestBytes as manifest7 } from "./fixtures/update-compatibility/contract-7/update-format.js";
import { canonicalManifestBytes as manifest8 } from "./fixtures/update-compatibility/contract-8/update-format.js";

const root = new URL("./fixtures/update-compatibility/", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

// Old structural decoders ignore additional object keys. Added optional fields
// are compatible; a new required input or changed existing field is not.
function withoutOptionalAdditions(
  current: unknown,
  recorded: unknown
): unknown {
  // Unions contain object schemas, too. Keep every member and its order so
  // adding/removing a variant or changing a literal remains incompatible.
  if (Array.isArray(current) && Array.isArray(recorded))
    return current.map((item, i) =>
      withoutOptionalAdditions(item, recorded[i])
    );
  if (
    !current ||
    !recorded ||
    typeof current !== "object" ||
    typeof recorded !== "object" ||
    Array.isArray(current) ||
    Array.isArray(recorded)
  )
    return current;
  const old = recorded as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(current)
      .filter(
        ([key, value]) =>
          key in old ||
          !(value && typeof value === "object" && "optional" in value)
      )
      .map(([key, value]) => [key, withoutOptionalAdditions(value, old[key])])
  );
}

it("only permits optional field additions inside existing union members", () => {
  const shape = (more: object) => ({
    union: [{ object: { id: "string", ...more } }],
  });
  const recorded = shape({});
  expect(
    withoutOptionalAdditions(shape({ at: { optional: "string" } }), recorded)
  ).toEqual(recorded);
  for (const changed of [
    shape({ at: "string" }),
    shape({ id: "number" }),
    { union: [] },
    { union: [...recorded.union, ...recorded.union] },
  ])
    expect(withoutOptionalAdditions(changed, recorded)).not.toEqual(recorded);
});

it("requires the previous contract generation before a release bump", () => {
  expect(
    readdirSync(root),
    `Record contract-${CONTRACT_VERSION - 1} using the procedure in packages/runner-protocol/update-compatibility.md before bumping CONTRACT_VERSION; never edit an existing generation.`
  ).toContain(`contract-${CONTRACT_VERSION - 1}`);
  expect(RUNNER_UPDATE_CONTRACT_FLOOR).toBe(7);
});

it("keeps recorded generations immutable", () => {
  const hashes = JSON.parse(read("sha256.json")) as Record<string, string>;
  for (const [path, digest] of Object.entries(hashes)) {
    expect(createHash("sha256").update(read(path)).digest("hex"), path).toBe(
      digest
    );
  }
});

for (const [contract, decoder, canonical] of [
  [7, old7, manifest7],
  [8, old8, manifest8],
] as const) {
  it(`preserves contract-${contract} recovery operation schemas and decodes its wire frames both ways`, () => {
    const recorded = JSON.parse(read(`contract-${contract}/surface.json`));
    const current = surface().operations;
    for (const [name, spec] of Object.entries(recorded)) {
      expect(withoutOptionalAdditions(current[name], spec), name).toEqual(spec);
    }
    const conversation = JSON.parse(
      read(`contract-${contract}/conversation.json`)
    );
    for (const frame of conversation.service) {
      expect(parseUpdateServiceFrame(frame)).toEqual(
        decoder.parseUpdateServiceFrame(frame)
      );
      expect(decoder.parseUpdateServiceFrame(frame)).not.toBeNull();
    }
    for (const frame of conversation.runner) {
      expect(parseUpdateStatus(frame)).toEqual(
        decoder.parseUpdateStatus(frame)
      );
      expect(decoder.parseUpdateStatus(frame)).not.toBeNull();
    }
    // The contract-7 upcall error enum is narrower than command errors.
    const oldUpcall = object({
      code: literal(
        "unauthenticated",
        "forbidden",
        "not_found",
        "too_large",
        "unavailable"
      ),
      message: string,
    });
    expect(oldUpcall.check(conversation.errors.upcall)).toBe(true);
    expect(upcallError.check(conversation.errors.upcall)).toBe(true);
    expect(runnerError.check(conversation.errors.command)).toBe(true);
    expect(conversation.errors.command.code).toBe("fenced");
    const manifest = conversation.manifest;
    expect(Buffer.from(canonicalManifestBytes(manifest)).toString()).toBe(
      conversation.signedBytes
    );
    expect(Buffer.from(canonical(manifest)).toString()).toBe(
      conversation.signedBytes
    );
  });
}

it("pins the supplemental retained-proof generation without changing original hashes", () => {
  const hashes = JSON.parse(read("retained-v1/sha256.json")) as Record<
    string,
    string
  >;
  for (const [path, digest] of Object.entries(hashes)) {
    expect(
      createHash("sha256")
        .update(read(`retained-v1/${path}`))
        .digest("hex"),
      path
    ).toBe(digest);
  }
});

for (const [contract, decoder, proof] of [
  [7, old7, proof7],
  [8, old8, proof8],
] as const) {
  it(`preserves contract-${contract} replay of session settings and quota updates`, () => {
    const at = "2026-12-12T00:00:00Z";
    const quota = {
      engine: "codex",
      observedAt: at,
      windows: [{ kind: "weekly", usedPercent: 5 }],
    };
    for (const event of [
      {
        type: "settings",
        source: "engine",
        settings: [
          {
            id: "model",
            role: "model",
            kind: "select",
            name: "Model",
            current: "a",
            choices: [
              {
                value: "a",
                name: "A",
                reasoningEfforts: { values: ["low"], recommended: "low" },
              },
            ],
          },
          {
            id: "fast-mode",
            role: "other",
            kind: "select",
            category: "speed",
            name: "Fast",
            current: "off",
            choices: [{ value: "off", name: "Off" }],
          },
        ],
      },
      {
        type: "turn",
        state: "settled",
        errorKind: "quota_exhausted",
        quotaRejectedAt: at,
        resetsAt: at,
        quota,
      },
      {
        type: "turn",
        state: "settled",
        errorKind: "quota_exhausted",
        quotaRejectedAt: at,
      },
      { type: "session_info", quota },
    ]) {
      const frame = {
        type: "event",
        v: SESSION_EVENTS_VERSION,
        seq: 1,
        at,
        event,
      };
      expect(hostMessage.check(frame)).toBe(true);
      expect(proof.hostMessage.check(frame)).toBe(true);
    }
  });

  it(`decodes contract-${contract} retained fence and NDJSON attach proof both ways`, () => {
    const tape = JSON.parse(
      read(`retained-v1/contract-${contract}/conversation.json`)
    );
    expect(decoder.parseUpdateServiceFrame(tape.fence)).toEqual(
      parseUpdateServiceFrame(tape.fence)
    );
    for (const status of [tape.fenceReady, tape.trial]) {
      expect(decoder.parseUpdateStatus(status)).toEqual(
        parseUpdateStatus(status)
      );
      expect(decoder.parseUpdateStatus(status)?.retained).toHaveLength(1);
    }
    for (const bytes of tape.toHost) {
      expect(bytes.endsWith("\n")).toBe(true);
      expect(proof.clientMessage.check(JSON.parse(bytes))).toBe(true);
      expect(clientMessage.check(JSON.parse(bytes))).toBe(true);
    }
    for (const bytes of tape.fromHost) {
      expect(bytes.endsWith("\n")).toBe(true);
      expect(proof.hostMessage.check(JSON.parse(bytes))).toBe(true);
      expect(hostMessage.check(JSON.parse(bytes))).toBe(true);
    }
  });
}
