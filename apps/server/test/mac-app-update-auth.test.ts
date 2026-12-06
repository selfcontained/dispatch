import { expect, it } from "vitest";
import { useInjectApp } from "./helpers/inject-app.js";
const ctx = useInjectApp({
  env: {
    DISPATCH_UPDATE_OWNER: "macos-app",
    DISPATCH_MAC_APP_TOKEN: "a".repeat(64),
  },
});
it("requires normal Dispatch auth for recovery retry, not the app control token", async () => {
  const request = {
    method: "POST" as const,
    url: "/api/v1/mac-app/update",
    payload: { action: "retry" },
  };
  expect((await ctx.app.inject(request)).statusCode).toBe(401);
  expect(
    (
      await ctx.app.inject({
        ...request,
        headers: { authorization: `Bearer ${"a".repeat(64)}` },
      })
    ).statusCode
  ).toBe(401);
  expect(
    (
      await ctx.app.inject({
        ...request,
        headers: { cookie: await ctx.sessionCookie() },
      })
    ).statusCode
  ).toBe(409);
  expect(
    (
      await ctx.app.inject({
        ...request,
        headers: {
          authorization: `Bearer ${await ctx.auth.getOrCreateAuthToken(ctx.pool)}`,
        },
      })
    ).statusCode
  ).toBe(409);
});
