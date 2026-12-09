// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { RunnerOnboarding } from "./runner-onboarding";
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
const clients: QueryClient[] = [];
afterEach(() => {
  cleanup();
  clients.forEach((c) => c.clear());
  clients.length = 0;
  vi.resetAllMocks();
});
const request = {
  id: "one",
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 600000).toISOString(),
};
function open(requests: (typeof request)[] = [], failure = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith("/approve")) {
      if (failure) throw new Error("The code is incorrect.");
      return { id: "runner", name: "Workshop runner" };
    }
    if (path === "/api/v1/runners/connect") return { requests };
    if (path === "/api/runners") return { runners: [] };
    return {
      command: "sudo dispatch runner connect https://controller",
      revision: "abc",
      version: "2.0.0",
      source: "dev",
    };
  });
  render(
    <QueryClientProvider client={client}>
      <RunnerOnboarding />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
  return client;
}
function fill() {
  fireEvent.change(screen.getByRole("textbox", { name: "Runner name" }), {
    target: { value: "Workshop runner" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Pairing code" }), {
    target: { value: "ABCD-1234" },
  });
}
it("keeps all four steps visible while moving from install to connect", async () => {
  open();
  await screen.findByTestId("runner-install-command");
  for (const title of [
    "Install on Linux",
    "Connect to Dispatch",
    "Approve",
    "Online",
  ])
    expect(screen.getByText(title)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Installed · continue" }));
  expect(await screen.findByTestId("runner-connect-command")).toBeTruthy();
  expect(screen.getByText("Waiting for the runner…")).toBeTruthy();
  expect(screen.getByText("Install on Linux")).toBeTruthy();
});
it("advances on request arrival, focuses name, then renders connecting and online", async () => {
  const client = open();
  await screen.findByTestId("runner-install-command");
  client.setQueryData(["runner-pairing-requests"], { requests: [request] });
  await screen.findByRole("textbox", { name: "Runner name" });
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Runner name" })
  );
  fill();
  fireEvent.submit(
    screen.getByRole("textbox", { name: "Pairing code" }).closest("form")!
  );
  await screen.findByText("Approved. Finishing setup on the runner.");
  expect(screen.getByText("Connecting")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  client.setQueryData(
    ["runners"],
    [{ id: "runner", name: "Workshop runner", status: "online" }]
  );
  await screen.findByText("Runner ready.");
  expect(
    screen.getByRole("button", { name: "Done" }).hasAttribute("disabled")
  ).toBe(false);
  expect(screen.getByText("Request received")).toBeTruthy();
});
it("keeps wrong-code errors in the approval step", async () => {
  open([request], true);
  await screen.findByRole("textbox", { name: "Runner name" });
  fill();
  fireEvent.submit(
    screen.getByRole("textbox", { name: "Pairing code" }).closest("form")!
  );
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The code is incorrect."
  );
  expect(screen.getByText("Connect to Dispatch")).toBeTruthy();
});
it("expands one pending request at a time", async () => {
  open([request, { ...request, id: "two" }]);
  await screen.findByRole("button", { name: "Request 2" });
  expect(screen.getAllByRole("textbox", { name: "Pairing code" })).toHaveLength(
    1
  );
  fireEvent.click(screen.getByRole("button", { name: "Request 2" }));
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("textbox", { name: "Runner name" })
    )
  );
});
it("keeps denied requests in Approve and restarts at Connect", async () => {
  open([request]);
  await screen.findByRole("button", { name: "Deny request" });
  fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
  await screen.findByText("Request denied.");
  expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
});
it("keeps expired requests in Approve with one restart action", async () => {
  const client = open([
    { ...request, expiresAt: new Date(Date.now() - 1000).toISOString() },
  ]);
  await screen.findByRole("textbox", { name: "Runner name" });
  client.setQueryData(["runner-pairing-requests"], { requests: [] });
  await screen.findByText("Request expired.");
  fireEvent.click(screen.getByRole("button", { name: "Start again" }));
  expect(await screen.findByTestId("runner-connect-command")).toBeTruthy();
});
