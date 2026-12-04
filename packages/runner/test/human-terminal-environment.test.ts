import { expect, it } from "vitest";
import { terminalEnvironment } from "../src/workload/terminal/pty.js";
it("does not inherit credential, identity, startup-hook or arbitrary application environment", () => {
  expect(
    terminalEnvironment({
      HOME: "/home/me",
      PATH: "/bin",
      DISPATCH_AUTH_TOKEN: "secret",
      DISPATCH_AGENT_ID: "agent",
      AWS_SECRET_ACCESS_KEY: "secret",
      NODE_OPTIONS: "hooks",
      BASH_ENV: "hooks",
    })
  ).toEqual({
    HOME: "/home/me",
    PATH: "/bin",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  });
});
