import assert from "node:assert/strict";
import {
  readFileSync,
  mkdtempSync,
  writeFileSync,
  chmodSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import YAML from "yaml";

const workflowText = readFileSync(".github/workflows/release.yml", "utf8");
const workflow = YAML.parse(workflowText);
const step = (job, name) =>
  workflow.jobs[job].steps.find((s) => s.name === name);

test("Mac jobs require the existing native ARM64 runner and verify tools before secrets", () => {
  for (const job of ["build-binaries", "build-macos-app"]) {
    assert.deepEqual(workflow.jobs[job]["runs-on"], [
      "self-hosted",
      "macOS",
      "ARM64",
    ]);
    assert.match(step(job, "Verify native macOS toolchain").run, /uname -m/);
  }
});

test("recovery does not enter bump branch and validates immutable tag before building", () => {
  const prepare = step("prepare-release", "Prepare release commit");
  assert.match(prepare.run, /workflow_dispatch.*&&.*-z "\$RECOVERY_TAG"/);
  assert.match(
    prepare.run,
    /checkout --detach "refs\/tags\/\$TAG\^\{commit\}"/
  );
  assert.match(
    prepare.run,
    /merge-base --is-ancestor HEAD "origin\/\$RELEASE_BRANCH"/
  );
  assert.match(prepare.run, /PACKAGE_VERSION.*!=.*TAG/);
  assert.match(prepare.run, /release \$TAG already exists/);
  assert.equal(prepare.env.RECOVERY_TAG, "${{ inputs.recovery_tag }}");
  assert.match(
    prepare.run,
    /artifact_name=.*GITHUB_RUN_ID.*GITHUB_RUN_ATTEMPT/
  );
});

test("runner update signing is checked before a tag exists, without giving the prepare job the key", () => {
  const steps = workflow.jobs["prepare-release"].steps;
  const index = (name) => steps.findIndex((s) => s.name === name);
  const before = step(
    "prepare-release",
    "Check runner update signing before tagging"
  );
  const after = step(
    "prepare-release",
    "Check runner update signing for the release commit"
  );
  assert.ok(index(before.name) < index("Prepare release commit"));
  assert.ok(index(after.name) > index("Prepare release commit"));
  // Exactly one of the two runs: a new release before its tag, an existing tag at its commit.
  assert.equal(
    before.if,
    "github.event_name == 'workflow_dispatch' && inputs.recovery_tag == ''"
  );
  assert.equal(
    after.if,
    "github.event_name != 'workflow_dispatch' || inputs.recovery_tag != ''"
  );
  for (const check of [before, after]) {
    assert.deepEqual(check.env, {
      RUNNER_UPDATE_SIGNING_KEY_PRESENT:
        "${{ secrets.RUNNER_UPDATE_SIGNING_KEY != '' }}",
      RUNNER_UPDATE_SIGNING_KEY_ID: "${{ vars.RUNNER_UPDATE_SIGNING_KEY_ID }}",
    });
    assert.match(check.run, /check-runner-update-keys\.mjs/);
  }
  // A new release always runs the check; only an existing tag may predate native runners.
  assert.doesNotMatch(before.run, /exit 0/);
  assert.match(after.run, /--runner-arch bin\/pack-release \|\| exit 0/);

  // Every reference to the secret is accounted for, wherever it appears:
  // the signing step's value and the two presence tests.
  assert.deepEqual(
    [
      ...workflowText.matchAll(
        /\$\{\{[^}]*secrets\.RUNNER_UPDATE_SIGNING_KEY\b[^}]*\}\}/g
      ),
    ].map(([expression]) => expression),
    [
      "${{ secrets.RUNNER_UPDATE_SIGNING_KEY != '' }}",
      "${{ secrets.RUNNER_UPDATE_SIGNING_KEY != '' }}",
      "${{ secrets.RUNNER_UPDATE_SIGNING_KEY }}",
    ]
  );
  assert.equal(
    workflowText.match(/secrets\.RUNNER_UPDATE_SIGNING_KEY\b/g).length,
    3
  );
  const holders = Object.entries(workflow.jobs).flatMap(([job, { steps }]) =>
    steps
      .filter((s) =>
        Object.values(s.env ?? {}).includes(
          "${{ secrets.RUNNER_UPDATE_SIGNING_KEY }}"
        )
      )
      .map((s) => `${job}: ${s.name}`)
  );
  assert.deepEqual(holders, ["publish-release: Sign native runner manifests"]);
});

for (const [job, cleanupName] of [
  ["build-binaries", "Delete temporary keychain"],
  ["build-macos-app", "Remove signing credentials"],
]) {
  test(`${job}: cleanup restores exact search list, deletes only owned secrets, even when restoration or deletion fails`, () => {
    const root = mkdtempSync(path.join(tmpdir(), "release-cleanup-test-"));
    try {
      const owned = path.join(root, "owned");
      const other = path.join(root, "unrelated");
      writeFileSync(other, "preserve");
      const security = path.join(root, "security");
      writeFileSync(
        security,
        '#!/usr/bin/env python3\nimport json,os,sys\nwith open(os.environ["CALLS"],"a") as f: f.write(json.dumps(sys.argv[1:])+"\\n")\nif os.environ.get("FAIL_RESTORE") and sys.argv[1]=="list-keychains": sys.exit(1)\nif os.environ.get("FAIL_DELETE") and sys.argv[1]=="delete-keychain": sys.exit(1)\n'
      );
      chmodSync(security, 0o755);
      const cleanup = step(job, cleanupName);
      assert.equal(cleanup.if, "always()");
      for (const fail of ["none", "restore", "delete", "both"]) {
        const init = spawnSync("mkdir", ["-p", owned]);
        assert.equal(init.status, 0);
        writeFileSync(
          path.join(owned, "search-list.txt"),
          '    "/Users/test/Library/Keychains/custom with spaces.keychain-db"\n    "/Users/test/login.keychain-db"\n'
        );
        const keychain = path.join(owned, "signing.keychain-db");
        writeFileSync(keychain, "synthetic");
        writeFileSync(path.join(owned, "developer-id.p12"), "synthetic");
        const calls = path.join(root, `calls-${fail}`);
        const result = spawnSync("bash", ["-c", cleanup.run], {
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            SIGNING_DIR: owned,
            DISPATCH_NOTARY_KEYCHAIN: keychain,
            CALLS: calls,
            ...(fail === "restore" || fail === "both"
              ? { FAIL_RESTORE: "1" }
              : {}),
            ...(fail === "delete" || fail === "both"
              ? { FAIL_DELETE: "1" }
              : {}),
          },
          encoding: "utf8",
        });
        const recorded = readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .map(JSON.parse);
        assert.deepEqual(recorded[0], [
          "list-keychains",
          "-d",
          "user",
          "-s",
          "/Users/test/Library/Keychains/custom with spaces.keychain-db",
          "/Users/test/login.keychain-db",
        ]);
        assert.equal(result.status === 0, fail === "none", result.stderr);
        assert.deepEqual(recorded[1], ["delete-keychain", keychain]);
        assert.equal(recorded.length, 2);
        assert.ok(!existsSync(owned));
        assert.ok(!existsSync(keychain));
        assert.ok(!existsSync(path.join(owned, "developer-id.p12")));
        if (fail !== "none")
          assert.match(result.stderr, /signing cleanup failed/);
        assert.ok(existsSync(other));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("recovery execution rejects unsafe inputs and never bumps or pushes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "release-recovery-test-"));
  const sha = "0c9066545f5e3191ff34bb660a05801f1b1cf18a";
  try {
    const mock = `#!/usr/bin/env python3
import os,sys,json
args=sys.argv[1:]
with open(os.environ['CALLS'],'a') as f: f.write(json.dumps([os.path.basename(sys.argv[0]),*args])+'\\n')
if os.path.basename(sys.argv[0])=='node': print(os.environ.get('PACKAGE_VERSION', '1.7.10')); sys.exit(0)
if os.path.basename(sys.argv[0])=='gh': sys.exit(0 if os.environ.get('EXISTS') else 1)
if args==['rev-parse','HEAD']: print(os.environ['ACTUAL_SHA'])
if args and args[0]=='rev-parse' and args[1]!='HEAD': print(os.environ.get('ACTUAL_OBJECT', 'a'*40))
if args[:2]==['merge-base','--is-ancestor'] and (os.environ.get('BAD_ANCESTRY') or (os.environ.get('MAIN_ONLY') and args[-1]!='origin/main')): sys.exit(1)
if args and args[0] in ['push','tag','commit']: sys.exit(99)
`;
    for (const command of ["git", "gh", "node"]) {
      const file = path.join(root, command);
      writeFileSync(file, mock);
      chmodSync(file, 0o755);
    }
    const script = step("prepare-release", "Prepare release commit")
      .run.replaceAll("${{ inputs.version }}", "patch")
      .replaceAll("${{ github.repository }}", "selfcontained/dispatch");
    const scenarios = [
      {},
      { RECOVERY_TAG: "v2.0.0", PACKAGE_VERSION: "2.0.0" },
      // The v2 beta channel is closed: beta tags no longer build anywhere.
      {
        RECOVERY_TAG: "v2.0.0-beta.21",
        PACKAGE_VERSION: "2.0.0-beta.21",
        GITHUB_REF: "refs/heads/agt_6500d94e4ff5/agent-4e4ff5",
        GITHUB_REF_NAME: "agt_6500d94e4ff5/agent-4e4ff5",
      },
      {
        GITHUB_EVENT_NAME: "push",
        RECOVERY_TAG: "",
        RECOVERY_COMMIT: "",
        RECOVERY_TAG_OBJECT: "",
        GITHUB_REF_NAME: "v2.0.0-beta.1",
        PACKAGE_VERSION: "2.0.0-beta.1",
        MAIN_ONLY: "1",
      },
      { RECOVERY_TAG: "v1.7.10;echo bad" },
      { RECOVERY_COMMIT: "" },
      { RECOVERY_TAG_OBJECT: "" },
      { ACTUAL_OBJECT: "b".repeat(40) },
      { ACTUAL_SHA: "f".repeat(40) },
      { BAD_ANCESTRY: "1" },
      { PACKAGE_VERSION: "1.7.9" },
      { EXISTS: "1" },
      { GITHUB_REF: "refs/heads/feature" },
    ];
    for (const [index, overrides] of scenarios.entries()) {
      const calls = path.join(root, `calls-${index}`);
      const output = path.join(root, `output-${index}`);
      const result = spawnSync("bash", ["-c", script], {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF_NAME: "main",
          GITHUB_REF: "refs/heads/main",
          RECOVERY_TAG: "v1.7.10",
          RECOVERY_COMMIT: sha,
          RECOVERY_TAG_OBJECT: "a".repeat(40),
          ACTUAL_SHA: sha,
          GITHUB_OUTPUT: output,
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
          CALLS: calls,
          ...overrides,
        },
        encoding: "utf8",
      });
      assert.equal(result.status === 0, index < 2, result.stderr);
      const recorded = existsSync(calls) ? readFileSync(calls, "utf8") : "";
      assert.doesNotMatch(recorded, /"(?:push|commit|tag)"/);
      if (index < 2)
        assert.match(
          readFileSync(output, "utf8"),
          new RegExp(`release_commit=${sha}`)
        );
      else assert.ok(!existsSync(output));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("appcast tests have dependencies and retries use producer artifact names", () => {
  const steps = workflow.jobs["build-macos-app"].steps;
  assert.ok(
    steps.findIndex((s) => s.run === "pnpm install --frozen-lockfile") <
      steps.findIndex((s) => s.name === "Test appcast publisher")
  );
  assert.equal(
    workflow.jobs["build-macos-app"].outputs.artifact_name,
    "${{ steps.artifact.outputs.name }}"
  );
  for (const job of ["publish-release", "publish-macos-appcast"]) {
    assert.ok(workflow.jobs[job].needs.includes("build-macos-app"));
    assert.equal(
      step(job, "Download macOS app").with.name,
      "${{ needs.build-macos-app.outputs.artifact_name }}"
    );
  }
});

test("publication fails before mutations when the remote tag object changes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "release-tag-guard-test-"));
  try {
    const gh = path.join(root, "gh");
    writeFileSync(
      gh,
      '#!/usr/bin/env python3\nimport os,sys\nif sys.argv[1]=="api": print(os.environ["REMOTE_OBJECT"]); sys.exit(0)\nwith open(os.environ["MUTATIONS"],"a") as f: f.write("mutation")\n'
    );
    chmodSync(gh, 0o755);
    for (const [job, name] of [
      ["publish-release", "Create GitHub prerelease from tested artifacts"],
      ["publish-macos-appcast", "Add the build to the preview channel"],
    ]) {
      const script = step(job, name)
        .run.replaceAll("${{ needs.prepare-release.outputs.tag }}", "v1.7.10")
        .replaceAll(
          "${{ needs.prepare-release.outputs.tag_object }}",
          "a".repeat(40)
        )
        .replaceAll("${{ github.repository }}", "selfcontained/dispatch");
      const mutations = path.join(root, "mutations");
      const result = spawnSync("bash", ["-c", script], {
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          REMOTE_OBJECT: "b".repeat(40),
          MUTATIONS: mutations,
        },
        encoding: "utf8",
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /release tag object changed/);
      assert.ok(!existsSync(mutations));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dispatch bumps every package on main from the newest reachable plain release", () => {
  const root = mkdtempSync(path.join(tmpdir(), "release-bump-test-"));
  const prepare = step("prepare-release", "Prepare release commit");
  const runner = "agt_6500d94e4ff5/agent-4e4ff5";
  assert.equal(prepare.env.BETA_BRANCH, undefined);
  assert.ok(
    !workflow.on.workflow_dispatch.inputs.version.options.includes("beta")
  );
  try {
    for (const [cmd, mock] of Object.entries({
      git: 'case "$1" in tag) if [ "$2" = --merged ]; then printf "%s\\n" v2.0.0-beta.20 v1.8.5; fi ;; ls-remote) exit 2 ;; esac',
      gh: '[ "$1" = api ]',
      npm: 'echo "v$2"',
      pnpm: "true",
      node: 'echo "$CURRENT"',
    })) {
      writeFileSync(
        path.join(root, cmd),
        `#!/bin/sh\necho "${cmd} $*" >> "$CALLS"\n${mock}\n`,
        { mode: 0o755 }
      );
    }
    for (const [branch, bump, current, next, previous] of [
      // The first main release after the merge: npm turns 2.0.0-beta.N into 2.0.0.
      ["main", "patch", "2.0.0-beta.20", "patch", "v1.8.5"],
      ["main", "beta"],
      [runner, "beta"],
      [runner, "minor"],
    ]) {
      const calls = path.join(root, "calls");
      writeFileSync(calls, "");
      const result = spawnSync(
        "bash",
        [
          "-c",
          prepare.run.replaceAll(
            "${{ github.repository }}",
            "selfcontained/dispatch"
          ),
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: root + ":" + process.env.PATH,
            BUMP: bump,
            CURRENT: current ?? "",
            GITHUB_REF_NAME: branch,
            GITHUB_REF: "refs/heads/" + branch,
            GITHUB_EVENT_NAME: "workflow_dispatch",
            RECOVERY_TAG: "",
            RECOVERY_COMMIT: "",
            RECOVERY_TAG_OBJECT: "",
            GITHUB_OUTPUT: path.join(root, "output"),
            GH_TOKEN: "fixture",
            GITHUB_RUN_ID: "1",
            GITHUB_RUN_ATTEMPT: "1",
            CALLS: calls,
          },
        }
      );
      assert.equal(result.status === 0, Boolean(next), result.stderr);
      const log = readFileSync(calls, "utf8");
      if (next) {
        for (const command of [
          "npm version " + next,
          "pnpm -r exec npm version " + next,
          "previous_tag_name=" + previous,
          "git push origin HEAD:" + branch,
        ])
          assert.ok(log.includes(command), log);
      } else assert.equal(log, "");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Mac build identity is computed once from the checked-out release version", () => {
  const job = workflow.jobs["build-macos-app"];
  assert.equal(job.env.DISPATCH_MAC_BUILD, undefined);
  const compute = step("build-macos-app", "Compute macOS build number");
  assert.match(compute.run, /require\("\.\/package.json"\)\.version/);
  assert.match(
    compute.run,
    /node scripts\/macos-build-number.mjs "\$VERSION" "\$GITHUB_RUN_ID" "\$GITHUB_RUN_ATTEMPT"/
  );
  assert.match(compute.run, /DISPATCH_MAC_BUILD=\$BUILD.*GITHUB_ENV/);
  assert.ok(
    job.steps.indexOf(compute) <
      job.steps.indexOf(
        step("build-macos-app", "Sign, notarize, and verify app")
      )
  );
  const packager = readFileSync("scripts/build-macos-app.mjs", "utf8");
  assert.match(
    packager,
    /macosBuildNumber\(\s*version,\s*process.env.GITHUB_RUN_ID,\s*process.env.GITHUB_RUN_ATTEMPT\s*\)/
  );
  assert.match(packager, /DISPATCH_MAC_BUILD disagrees/);
});

test("native lane permits absent script only for legacy recovery and propagates failures", () => {
  const root = mkdtempSync(path.join(tmpdir(), "release-native-policy-"));
  const native = step("verify-release", "Native runner smoke");
  assert.equal(native.env.RECOVERY_TAG, "${{ inputs.recovery_tag }}");
  try {
    writeFileSync(
      path.join(root, "pnpm"),
      '#!/bin/sh\necho called > "$CALLS"\nexit "$NATIVE_EXIT"\n',
      { mode: 0o755 }
    );
    for (const [hasScript, recovery, nativeExit, expected, called] of [
      [false, "v1.7.10", "0", 0, false],
      [false, "", "0", 1, false],
      [true, "", "0", 0, true],
      [true, "v1.7.10", "9", 9, true],
      [true, "", "9", 9, true],
    ]) {
      const calls = path.join(root, "calls");
      rmSync(calls, { force: true });
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          scripts: hasScript ? { "test:native": "fixture" } : {},
        })
      );
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", native.run], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${root}:${process.env.PATH}`,
          RECOVERY_TAG: recovery,
          NATIVE_EXIT: nativeExit,
          CALLS: calls,
        },
      });
      assert.equal(result.status, expected, result.stdout + result.stderr);
      assert.equal(existsSync(calls), called);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
