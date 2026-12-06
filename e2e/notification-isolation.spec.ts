import { expect, test, waitForNotificationDecision } from "./fixtures";
import { cleanupE2EAgents, createAgentViaAPI, loadApp } from "./helpers";

test.afterEach(async ({ request }) => {
  await cleanupE2EAgents(request);
});

test("shared notifications keep this journey's toast and exclude another journey's toast", async ({
  page,
  request,
  notificationOwners,
}) => {
  await page.setViewportSize({ width: 390, height: 500 });
  const own = await createAgentViaAPI(request);
  const foreign = await createAgentViaAPI(request);
  // Model an agent owned by a different test on the same server.
  notificationOwners.delete(foreign.id);
  const toast = (agentId: string, message: string) => ({
    type: "attention.toast",
    toastId: agentId,
    agentId,
    agentName: message,
    kind: "notice",
    message,
    target: null,
  });
  await page.route("**/api/v1/events?*", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: [
        toast(foreign.id, "Foreign journey notice"),
        toast(own.id, "Own journey notice"),
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(""),
    })
  );
  // Both messages arrive on the application's real EventSource. The shared
  // fixture filters the foreign one; Sonner still renders the owned one.
  await loadApp(page);
  expect(await waitForNotificationDecision(page, foreign.id)).toBe(false);
  expect(await waitForNotificationDecision(page, own.id)).toBe(true);
  await expect(
    page
      .locator("[data-sonner-toast]")
      .filter({ hasText: "Own journey notice" })
  ).toBeVisible();
  await expect(
    page
      .locator("[data-sonner-toast]")
      .filter({ hasText: "Foreign journey notice" })
  ).toHaveCount(0);
});
