import { defineConfig } from "@playwright/test";

// Allow self-signed certs when running e2e against a TLS-enabled dev server.
// e2e-isolated.sh unsets TLS_CERT so this only fires for manual TLS test runs.
if (process.env.TLS_CERT) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

const devPort = process.env.E2E_PORT ?? "8788";
const protocol = process.env.TLS_CERT ? "https" : "http";
const baseURL = `${protocol}://127.0.0.1:${devPort}`;
const databaseUrl =
  process.env.DATABASE_URL ??
  "postgres://dispatch:dispatch@127.0.0.1:5433/dispatch_dev";
const filesRoot =
  process.env.DISPATCH_FILES_ROOT ?? `${process.env.HOME}/.dispatch/files-dev`;
const agentRuntime =
  process.env.DISPATCH_AGENT_RUNTIME === "acp" ? "acp" : "inert";

export default defineConfig({
  testDir: "./e2e",
  // The remote-runner acceptance needs Docker runners; it has its own config.
  testIgnore: "**/remote-runner/**",
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // The retry is diagnostic: a retry-pass must still fail CI.
  failOnFlakyTests: !!process.env.CI,
  reporter: [
    ["list"],
    ["json", { outputFile: "test-results/results.json" }],
    ["junit", { outputFile: "test-results/junit.xml" }],
  ],
  use: {
    baseURL,
    headless: true,
    ignoreHTTPSErrors: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    // The prod build registers a Workbox service worker that precaches in
    // the background and takes over later navigations mid-test. A
    // SW-intercepted lazy chunk can come back net::ERR_ABORTED, which
    // fails the import and swaps the route for its error boundary. No spec
    // covers the PWA, so keep every page on plain network loads.
    serviceWorkers: "block",
    extraHTTPHeaders: {},
  },
  webServer: {
    // `start` runs the server without `bun --watch`. Watch mode is actively
    // harmful here: `prepare:runtime-assets` (run by test/check/build/start)
    // unconditionally rewrites apps/server/src/generated/runtime-assets.js,
    // which is inside the watched tree. Any concurrent pnpm task therefore
    // restarted the server mid-run and surfaced as `socket hang up` on
    // whatever request was in flight. E2E never needs hot reload.
    command: process.env.E2E_SKIP_WEB_BUILD
      ? "pnpm run start"
      : "pnpm run build:web && pnpm run start",
    env: {
      DATABASE_URL: databaseUrl,
      DISPATCH_PORT: devPort,
      DISPATCH_FILES_ROOT: filesRoot,
      DISPATCH_AGENT_RUNTIME: agentRuntime,
    },
    url: `${baseURL}/api/v1/health`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  // Each journey owns its records. No global-settings suite or dependency chain.
  workers: 4,
  fullyParallel: false,
});
