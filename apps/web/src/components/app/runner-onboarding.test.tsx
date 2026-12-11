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
function open(
  requests: (typeof request)[] = [],
  failure = false,
  override?: (path: string) => unknown
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  vi.mocked(api).mockImplementation(async (url) => {
    const [path, query] = url.split("?") as [string, string?];
    const overridden = override?.(path);
    if (overridden !== undefined) return await overridden;
    if (path.endsWith("/approve")) {
      if (failure) throw new Error("The code is incorrect.");
      return { id: "runner", name: "Workshop runner" };
    }
    if (path === "/api/v1/runners/connect") return { requests };
    if (path === "/api/runners") return { runners: [] };
    if (path.endsWith("/addresses"))
      return {
        preferred: "192.168.1.10",
        addresses: [
          { address: "192.168.1.10", interface: "en0" },
          { address: "10.0.0.5", interface: "utun1" },
        ],
      };
    const address = new URLSearchParams(query).get("address");
    if (path.endsWith("/connect-command") && address)
      return { command: `sudo dispatch runner connect https://${address}` };
    if (path.endsWith("/installer") && address)
      return { command: `install from https://${address}` };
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
  expect(
    screen.getByRole("list", { name: "Runner setup progress" }).textContent
  ).toContain("Install");
  fireEvent.click(screen.getByRole("button", { name: "Installed · continue" }));
  expect(await screen.findByTestId("runner-connect-command")).toBeTruthy();
  expect(screen.getByText("Waiting for the runner…")).toBeTruthy();
  expect(screen.getByText("Step 2 of 4")).toBeTruthy();
});
it("advances on request arrival, then renders connecting and online", async () => {
  const client = open();
  await screen.findByTestId("runner-install-command");
  client.setQueryData(["runner-pairing-requests"], { requests: [request] });
  await screen.findByRole("textbox", { name: "Runner name" });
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
  expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(1);
  expect(
    screen.getByRole("button", { name: "Done" }).hasAttribute("disabled")
  ).toBe(false);
  expect(screen.getAllByText("Step 4 of 4").length).toBeGreaterThan(0);
});
it("keeps wrong-code errors in the approval step", async () => {
  open([request], true);
  await screen.findByRole("textbox", { name: "Runner name" });
  fill();
  fireEvent.click(screen.getByRole("button", { name: "Approve runner" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The code is incorrect."
  );
  expect(screen.getByText("Step 3 of 4")).toBeTruthy();
});
it("expands one pending request at a time", async () => {
  open([request, { ...request, id: "two" }]);
  await screen.findByRole("button", { name: "Request 2" });
  expect(screen.getAllByRole("textbox", { name: "Pairing code" })).toHaveLength(
    1
  );
  fireEvent.click(screen.getByRole("button", { name: "Request 2" }));
  await waitFor(() =>
    expect(
      screen.getAllByRole("textbox", { name: "Runner name" })
    ).toHaveLength(1)
  );
});
it("keeps denied requests in Approve and restarts at Connect", async () => {
  open([request]);
  await screen.findByRole("button", { name: "Deny request" });
  fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
  await screen.findByText("Request denied.");
  fireEvent.click(screen.getByRole("button", { name: "Start again" }));
  expect(await screen.findByTestId("runner-connect-command")).toBeTruthy();
});
it("keeps expired requests in Approve with one restart action", async () => {
  const client = open([
    { ...request, expiresAt: new Date(Date.now() - 1000).toISOString() },
  ]);
  await screen.findByRole("textbox", { name: "Runner name" });
  client.setQueryData(["runner-pairing-requests"], { requests: [] });
  await screen.findByText("Request ended.");
  fireEvent.click(screen.getByRole("button", { name: "Start again" }));
  expect(await screen.findByTestId("runner-connect-command")).toBeTruthy();
});

it.each([
  { reason: "gh_missing", ghVersion: null, minimum: "2.57.0" },
  { reason: "gh_too_old", ghVersion: "2.45.0", minimum: "2.57.0" },
  { reason: "verification_failed" },
])("shows the blocked-download reason: $reason", async (blocked) => {
  open([], false, (path) =>
    path.endsWith("/installer") ? { command: null, blocked } : undefined
  );
  expect(await screen.findByTestId("runner-downloads-blocked")).toBeTruthy();
  if (blocked.reason !== "verification_failed")
    expect(screen.getByRole("link", { name: /GitHub CLI/ })).toBeTruthy();
});
it("refreshes a blocked installer when server state changes", async () => {
  const client = open([], false, (path) =>
    path.endsWith("/installer")
      ? {
          command: null,
          blocked: { reason: "gh_missing", ghVersion: null, minimum: "2.57.0" },
        }
      : undefined
  );
  await screen.findByTestId("runner-downloads-blocked");
  client.setQueriesData(
    { queryKey: ["runner-installer"] },
    { command: "install runner" }
  );
  expect(await screen.findByTestId("runner-install-command")).toBeTruthy();
});
it.each(["installer", "connect-command"])(
  "retries a failed %s query",
  async (endpoint) => {
    let failed = true;
    open([], false, (path) =>
      path.endsWith("/" + endpoint) && failed
        ? Promise.reject(new Error("offline"))
        : undefined
    );
    if (endpoint === "connect-command")
      fireEvent.click(
        screen.getByRole("button", { name: "Installed · continue" })
      );
    await screen.findByRole("button", { name: "Try again" });
    expect(
      screen
        .getByTestId("runner-wizard-footer")
        .contains(screen.getByRole("button", { name: "Try again" }))
    ).toBe(true);
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByTestId(
        endpoint === "installer"
          ? "runner-install-command"
          : "runner-connect-command"
      )
    ).toBeTruthy();
  }
);
it("keeps the remaining request available after denying another", async () => {
  open([request, { ...request, id: "two" }]);
  await screen.findByRole("button", { name: "Request 2" });
  fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Request 2" })).toBeNull()
  );
  expect(screen.getByRole("textbox", { name: "Pairing code" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
});
it("preserves the active form when another request disappears", async () => {
  const client = open([request, { ...request, id: "two" }]);
  await screen.findByRole("button", { name: "Request 2" });
  fill();
  client.setQueryData(["runner-pairing-requests"], { requests: [request] });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Request 2" })).toBeNull()
  );
  expect(
    (screen.getByRole("textbox", { name: "Pairing code" }) as HTMLInputElement)
      .value
  ).toBe("ABCD-1234");
});
it.each(["approve", "deny"])(
  "refetches a request that becomes terminal after a failed %s",
  async (action) => {
    let requests = [request];
    open([], false, (path) => {
      if (path === "/api/v1/runners/connect") return { requests };
      if (
        action === "approve"
          ? path.endsWith("/approve")
          : path.endsWith("/connect/one")
      ) {
        requests = [];
        return Promise.reject(new Error("Too many attempts."));
      }
    });
    await screen.findByRole("textbox", { name: "Runner name" });
    fill();
    fireEvent.click(
      screen.getByRole("button", {
        name: action === "approve" ? "Approve runner" : "Deny request",
      })
    );
    expect(await screen.findByText("Request ended.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
  }
);
it.each(["approve", "deny"])(
  "ignores a late %s response after closing",
  async (action) => {
    let resolve!: (result: unknown) => void;
    const response = new Promise((done) => {
      resolve = done;
    });
    open([request], false, (path) =>
      (
        action === "approve"
          ? path.endsWith("/approve")
          : path.endsWith("/connect/one")
      )
        ? response
        : undefined
    );
    await screen.findByRole("textbox", { name: "Runner name" });
    fill();
    fireEvent.click(
      screen.getByRole("button", {
        name: action === "approve" ? "Approve runner" : "Deny request",
      })
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    resolve({ id: "runner", name: "Workshop runner" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
    expect(
      await screen.findByRole("textbox", { name: "Runner name" })
    ).toBeTruthy();
    expect(
      screen.queryByText("Approved. Finishing setup on the runner.")
    ).toBeNull();
    expect(screen.queryByText("Request denied.")).toBeNull();
  }
);

it("clears an ended notice when approval wins a refetch race", async () => {
  let resolve!: (result: unknown) => void;
  const response = new Promise((done) => {
    resolve = done;
  });
  const client = open([request], false, (path) =>
    path.endsWith("/approve") ? response : undefined
  );
  await screen.findByRole("textbox", { name: "Runner name" });
  fill();
  fireEvent.click(screen.getByRole("button", { name: "Approve runner" }));
  client.setQueryData(["runner-pairing-requests"], { requests: [] });
  await screen.findByText("Request ended.");
  resolve({ id: "runner", name: "Workshop runner" });
  await screen.findByText("Approved. Finishing setup on the runner.");
  client.setQueryData(
    ["runners"],
    [{ id: "runner", name: "Workshop runner", status: "online" }]
  );
  expect(await screen.findByRole("button", { name: "Done" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
});

it("explains a confirmed wrong-code lockout", async () => {
  let requests = [request];
  open([], false, (path) => {
    if (path === "/api/v1/runners/connect") return { requests };
    if (path.endsWith("/approve")) {
      requests = [];
      return Promise.reject(
        new Error("Too many incorrect codes; the runner must connect again.")
      );
    }
  });
  await screen.findByRole("textbox", { name: "Runner name" });
  fill();
  fireEvent.click(screen.getByRole("button", { name: "Approve runner" }));
  expect(await screen.findByText("Too many wrong codes.")).toBeTruthy();
  expect(screen.queryByText("Request ended.")).toBeNull();
  expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
});

async function commandText(testId: string, text: string) {
  await waitFor(() =>
    expect(screen.getByTestId(testId).textContent).toBe(text)
  );
}

it("writes a typed address into both commands and remembers it", async () => {
  localStorage.setItem(
    "dispatch:runnerAddress",
    JSON.stringify({ address: "100.64.0.9", custom: true })
  );
  vi.resetModules();
  const { api: freshApi } = await import("@/lib/api");
  const { RunnerOnboarding: Fresh } = await import("./runner-onboarding");
  vi.mocked(freshApi).mockImplementation(async (url) => {
    const [path, query] = url.split("?") as [string, string?];
    const address = new URLSearchParams(query).get("address");
    if (path.endsWith("/addresses"))
      return { preferred: "192.168.1.10", addresses: [] };
    if (path === "/api/v1/runners/connect") return { requests: [] };
    return { command: `${path.split("/").at(-1)} ${address}` };
  });
  const client = new QueryClient();
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <Fresh />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Add runner" }));
  await commandText("runner-install-command", "installer 100.64.0.9");
  fireEvent.click(screen.getByRole("button", { name: "Installed · continue" }));
  await commandText("runner-connect-command", "connect-command 100.64.0.9");
  localStorage.clear();
});

it("shows the chosen address on Connect and goes back to change it", async () => {
  open();
  await screen.findByTestId("runner-install-command");
  fireEvent.click(screen.getByRole("button", { name: "Installed · continue" }));
  expect(
    (await screen.findByTestId("runner-address-summary")).textContent
  ).toMatch(/Runner connects to.*192\.168\.1\.10/);
  fireEvent.click(screen.getByRole("button", { name: "Change address" }));
  expect(await screen.findByText("Step 1 of 4")).toBeTruthy();
  expect(
    screen.getByRole("combobox", { name: "Runner connects to" })
  ).toBeTruthy();
});

it("backs out of a typed address with Escape, keeping the dialog", async () => {
  Element.prototype.scrollIntoView ??= () => {};
  open();
  const selector = () =>
    screen.getByRole("combobox", { name: "Runner connects to" });
  await screen.findByTestId("runner-install-command");
  fireEvent.keyDown(selector(), { key: "Enter" });
  fireEvent.keyDown(await screen.findByRole("option", { name: "Other…" }), {
    key: "Enter",
  });
  fireEvent.keyDown(
    await screen.findByRole("textbox", { name: "Hostname or IP address" }),
    { key: "Escape" }
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(selector()));
});

it("does not take an action item from type-ahead", async () => {
  open();
  await screen.findByTestId("runner-install-command");
  fireEvent.keyDown(
    screen.getByRole("combobox", { name: "Runner connects to" }),
    { key: "o" }
  );
  expect(screen.queryByRole("textbox")).toBeNull();
});
