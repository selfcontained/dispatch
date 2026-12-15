import { expect, test } from "./fixtures";
import {
  authHeaders,
  callMcpToolViaAPI,
  cleanupE2EAgents,
  createAgentViaAPI,
} from "./helpers";

test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ request }) => {
  await cleanupE2EAgents(request);
});

test("a peer turn stays quiet through reload and inspection, while handoffs and Stop remain available", async ({
  request,
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  async function capture(name: string) {
    await testInfo.attach(name, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  }
  const target = await createAgentViaAPI(request, {
    name: "e2e-background-recipient",
  });
  const peer = await createAgentViaAPI(request, {
    name: "e2e-background-sender",
  });
  for (const { id } of [target, peer]) {
    await expect
      .poll(
        async () =>
          (
            await (
              await request.get(`/api/v1/agents/${id}`, {
                headers: authHeaders(),
              })
            ).json()
          ).agent.status
      )
      .toBe("running");
  }
  await page.goto(`/agents/${target.id}`, { waitUntil: "domcontentloaded" });
  const editor = page.getByTestId("chat-composer-input");
  await editor.fill("Keep my draft");
  await callMcpToolViaAPI(request, peer.id, "post", {
    to: target.id,
    text: "Check the layout sleep:30000",
  });
  const inspect = page.getByRole("button", { name: "Inspect background turn" });
  const scroll = page.getByTestId("chat-scroll");
  const waiting = "Waiting for the requested delay";
  await expect(inspect).toBeVisible({ timeout: 15000 });
  await expect(scroll).not.toContainText(waiting);
  await inspect.click();
  await expect(scroll).toContainText(waiting);
  await page.getByRole("button", { name: "Close background turn" }).click();
  await expect(scroll).not.toContainText(waiting);
  await expect(editor).toContainText("Keep my draft");
  await callMcpToolViaAPI(request, target.id, "post", {
    text: "Layout ready to review",
    attachments: [
      { type: "preview", title: "Revised sign-in", url: page.url() },
    ],
  });
  await callMcpToolViaAPI(request, target.id, "post", {
    text: "Where should the warning go?",
    question: {
      options: [{ label: "Above sign-in" }, { label: "Below sign-in" }],
    },
  });
  const preview = scroll.getByText("Revised sign-in", { exact: true });
  const choice = scroll.getByRole("button", {
    name: "Above sign-in",
    exact: true,
  });
  await expect(preview).toHaveCount(1);
  await expect(choice).toHaveCount(1);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(inspect).toBeVisible();
  await expect(scroll).not.toContainText(waiting);
  await expect(
    scroll.getByText("Layout ready to review", { exact: true })
  ).toHaveCount(1);
  await expect(preview).toHaveCount(1);
  await expect(choice).toHaveCount(1);
  await capture("quiet peer turn");
  await page.getByTestId("chat-stop-turn").click();
  await expect(scroll.getByTestId("harness-interrupted")).toBeVisible({
    timeout: 15000,
  });
  await expect(inspect).toHaveCount(0);
  await capture("stopped turn");
  await choice.click();
  const answer = scroll.getByTestId("chat-question-answer");
  await expect(answer).toContainText("Above sign-in");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(answer).toContainText("Above sign-in");
  await expect(choice).toHaveCount(0);
  await capture("saved background answer");
});
