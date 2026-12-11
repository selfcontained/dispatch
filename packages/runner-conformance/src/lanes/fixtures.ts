const PR_HEAD_OID = "a".repeat(40);
const PR_BASE_OID = "b".repeat(40);

const FIXTURE_PR_VIEW_JSON = JSON.stringify({
  number: 7,
  title: "Fixture PR",
  body: "Fixture body",
  state: "OPEN",
  isDraft: false,
  mergedAt: null,
  additions: 3,
  deletions: 1,
  baseRefName: "main",
  headRefName: "feature/pr-7",
  headRefOid: PR_HEAD_OID,
  files: [{ path: "src/fixture.ts", additions: 3, deletions: 1 }],
  statusCheckRollup: [],
});

const FIXTURE_PR_DETAILS_GRAPHQL = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        number: 7,
        title: "Fixture PR",
        body: "Fixture body",
        baseRefName: "main",
        headRefName: "feature/pr-7",
        baseRefOid: PR_BASE_OID,
        headRefOid: PR_HEAD_OID,
        additions: 3,
        deletions: 1,
        files: {
          pageInfo: { hasNextPage: false },
          nodes: [{ path: "src/fixture.ts", additions: 3, deletions: 1 }],
        },
      },
    },
  },
});

const FIXTURE_PR_STATUS_GRAPHQL = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        title: "Fixture PR",
        state: "OPEN",
        isDraft: false,
        headRefOid: PR_HEAD_OID,
        commits: {
          nodes: [
            {
              commit: {
                oid: PR_HEAD_OID,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        databaseId: 1,
                        name: "ci",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                        detailsUrl:
                          "https://github.com/fixture/sample/actions/runs/1",
                        startedAt: "2026-01-01T00:00:00Z",
                        completedAt: "2026-01-01T00:01:00Z",
                        checkSuite: {
                          app: { slug: "github-actions" },
                          workflowRun: { workflow: { id: 1 } },
                        },
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
  },
});

/** Finite CLI fixture: no provider, credentials, or network; unknown calls fail closed. */
export const FIXTURE_GITHUB = `#!/bin/sh
set -eu
config="\${GH_CONFIG_DIR:-$HOME/.config/gh}"
mkdir -p "$config"
printf '%s\\n' "$*" >> "$config/fixture-invocations"
case "$*" in
  'config get user --host github.com')
    if [ -f "$config/fixture-signed-in" ]; then printf 'fixture-user\\n'; exit 0; fi
    printf 'could not find key "user"\\n' >&2; exit 1 ;;
  'auth token --hostname github.com')
    if [ -f "$config/fixture-signed-in" ]; then printf 'gho_fixturetoken123\\n'; exit 0; fi
    exit 1 ;;
  'auth login --hostname github.com --web')
    printf 'First copy your one-time code: ABCD-1234\\n' >&2
    exec sleep 300 ;;
  *'user/repos'*)
    case "$*" in *'page=1 '*) printf '%s\\n' '[{"name":"fixture/sample","url":"https://github.com/fixture/sample"}]';; *) printf '[]\\n';; esac ;;
  *'repos/fixture/sample/branches?per_page=100'*) printf '%s\\n' '["main","feature/fixture"]' ;;
  *'repos/fixture/sample --jq .default_branch'*) printf 'main\\n' ;;
  *'repos/fixture/sample/pulls/7 --jq {url:.head.repo.clone_url,branch:.head.ref}'*)
    printf '%s\\n' '{"url":"https://github.com/fixture/sample.git","branch":"feature/pr-7"}' ;;
  *'repos/fixture/sample/pulls/7 --jq .base.sha'*)
    printf '${PR_BASE_OID}\\n' ;;
  *'repos/fixture/sample/pulls/7 --jq .number'*)
    printf '7\\n' ;;
  *'repos/fixture/sample/compare/${PR_BASE_OID}...${PR_HEAD_OID}'*)
    printf '%s\\n' '[{"path":"src/fixture.ts","additions":3,"deletions":1,"patch":"@@ -1 +1,3 @@\\n-old\\n+new\\n"}]' ;;
  'pr view 7 --repo fixture/sample --json '*)
    printf '%s\\n' '${FIXTURE_PR_VIEW_JSON}' ;;
  *'api graphql'*'baseRefOid'*)
    printf '%s\\n' '${FIXTURE_PR_DETAILS_GRAPHQL}' ;;
  *'api graphql'*'statusCheckRollup'*)
    printf '%s\\n' '${FIXTURE_PR_STATUS_GRAPHQL}' ;;
  *' user --jq '*) printf '%s\\n' '{"login":"fixture-user","id":12345,"name":"Fixture User"}' ;;
  'auth logout '*) rm -f "$config/fixture-signed-in" ;;
  *) printf 'Unexpected fixture gh invocation: %s\\n' "$*" >&2; exit 64 ;;
esac
`;

/** Fresh cached Claude usage fixture so engine.usage stays offline and never touches Keychain. */
export function fixtureClaudeUsageJson(nowMs = Date.now()): string {
  return JSON.stringify({
    cachedUsageUtilization: {
      fetchedAtMs: nowMs + 3_600_000,
      utilization: {
        five_hour: {
          utilization: 42,
          resets_at: "2099-01-01T00:00:00.000Z",
        },
      },
    },
  });
}

/** Finite engine CLI fixture: no provider, credentials, or network; unknown calls fail closed. */
export const FIXTURE_ENGINE = `#!/bin/sh
set -eu
state="$HOME/.config/fixture-engine/plugin-state"
mkt="$HOME/.config/fixture-engine/marketplace"
manifest="$mkt/plugins/dispatch/.claude-plugin/plugin.json"
case "$*" in
  --version)
    printf '0.0.0-fixture\\n' ;;
  'auth status --json')
    printf '{"loggedIn":true,"email":"fixture@example.invalid"}\\n' ;;
  'auth login')
    printf 'https://fixture.example.invalid/oauth/authorize?state=fixture\\n'
    IFS= read -r code || exit 1
    case "$code" in
      fixture-ok) exit 0 ;;
      fixture-bad) printf 'Invalid fixture code\\n' >&2; exit 1 ;;
      *) printf 'Unexpected fixture login code: %s\\n' "$code" >&2; exit 64 ;;
    esac ;;
  'plugin list --json')
    if [ -f "$state/installed" ]; then
      ver=$(cat "$state/installed")
      printf '[{"id":"dispatch@dispatch","version":"%s","enabled":true}]\\n' "$ver"
    else
      printf '[]\\n'
    fi ;;
  'plugin marketplace list --json')
    if [ -f "$state/marketplace" ]; then
      printf '[{"name":"dispatch","installLocation":"%s"}]\\n' "$mkt"
    else
      printf '[]\\n'
    fi ;;
  'plugin marketplace add selfcontained/dispatch')
    mkdir -p "$state" "$mkt/plugins/dispatch/.claude-plugin"
    : > "$state/marketplace"
    if [ ! -f "$manifest" ]; then printf '{"version":"1.0.0"}\\n' > "$manifest"; fi ;;
  'plugin marketplace update dispatch')
    mkdir -p "$state" "$mkt/plugins/dispatch/.claude-plugin"
    if [ -f "$state/installed" ]; then
      printf '{"version":"1.1.0"}\\n' > "$manifest"
    else
      printf '{"version":"1.0.0"}\\n' > "$manifest"
    fi ;;
  'plugin install dispatch@dispatch')
    mkdir -p "$state"
    printf '1.0.0\\n' > "$state/installed" ;;
  'plugin update dispatch@dispatch -y')
    mkdir -p "$state"
    printf '1.1.0\\n' > "$state/installed" ;;
  *)
    printf 'Unexpected fixture engine invocation: %s\\n' "$*" >&2
    exit 64 ;;
esac
`;
