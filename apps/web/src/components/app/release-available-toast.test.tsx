// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { toast } from "@/components/ui/toast";
import { api } from "@/lib/api";
import { ReleaseAvailableToast } from "./release-available-toast";

vi.mock("@/components/ui/toast", () => ({
  toast: { info: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
const snapshot = vi.hoisted(() => ({
  current: {
    updateAvailable: true,
    latestTag: "v99.0.0",
    channel: "stable",
  } as {
    updateAvailable: boolean;
    latestTag: string;
    currentTag?: string;
    channel: string;
  },
}));
vi.mock("@/hooks/use-cached-release-info", () => ({
  useCachedReleaseInfo: () => ({ data: { snapshot: snapshot.current } }),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  snapshot.current = {
    updateAvailable: true,
    latestTag: "v99.0.0",
    channel: "stable",
  };
});

function mount(version?: object) {
  const client = new QueryClient();
  if (version) client.setQueryData(["release", "app-version"], version);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReleaseAvailableToast />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return client;
}

describe("release toast ownership", () => {
  it("suppresses the toast on Mac-app installs", () => {
    mount({ updateOwner: "macos-app" });
    expect(toast.info).not.toHaveBeenCalled();
  });
  it("waits for ownership before offering an update", () => {
    vi.mocked(api).mockReturnValue(new Promise(() => {}));
    mount();
    expect(toast.info).not.toHaveBeenCalled();
  });
  it("keeps the existing server update action without updateOwner", async () => {
    vi.mocked(api).mockResolvedValue({});
    mount({});
    await waitFor(() => expect(toast.info).toHaveBeenCalled());
    const options = vi.mocked(toast.info).mock.calls[0][1]!;
    if (
      options.action &&
      typeof options.action === "object" &&
      "onClick" in options.action
    ) {
      await options.action.onClick({} as never);
    }
    expect(api).toHaveBeenCalledWith("/api/v1/release/update", {
      method: "POST",
      body: JSON.stringify({ tag: "v99.0.0" }),
    });
  });
});

async function clickUpdateNow() {
  await waitFor(() => expect(toast.info).toHaveBeenCalled());
  const options = vi.mocked(toast.info).mock.calls.at(-1)![1]!;
  const preventDefault = vi.fn();
  await act(async () => {
    await options.action!.onClick({ preventDefault } as never);
  });
  return { options, preventDefault };
}

describe("updating from 1.x onto v2", () => {
  it("asks first and posts nothing until confirmed", async () => {
    snapshot.current = {
      updateAvailable: true,
      latestTag: "v2.0.0-beta.1",
      currentTag: "v1.8.4",
      channel: "stable",
    };
    vi.mocked(api).mockResolvedValue({});
    mount({});
    const { options, preventDefault } = await clickUpdateNow();

    expect(options.description).toBeUndefined();
    expect(preventDefault).toHaveBeenCalled();
    expect(api).not.toHaveBeenCalledWith(
      "/api/v1/release/update",
      expect.anything()
    );
    screen.getByRole("alertdialog", { description: /kept 30 days/ });
    expect(screen.getByTestId("v2-update-confirm").textContent).toContain(
      "Merges projects that share a repository"
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Update to v2.0.0-beta.1" })
    );
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith("/api/v1/release/update", {
        method: "POST",
        body: JSON.stringify({ tag: "v2.0.0-beta.1" }),
      })
    );
    await waitFor(() =>
      expect(screen.queryByTestId("v2-update-confirm")).toBeNull()
    );
  });

  it("posts nothing when the confirmation is cancelled", async () => {
    snapshot.current = {
      updateAvailable: true,
      latestTag: "v2.0.0-beta.1",
      currentTag: "v1.8.4",
      channel: "stable",
    };
    vi.mocked(api).mockResolvedValue({});
    mount({});
    await clickUpdateNow();

    fireEvent.click(screen.getByTestId("v2-update-cancel-button"));
    await waitFor(() =>
      expect(screen.queryByTestId("v2-update-confirm")).toBeNull()
    );
    expect(api).not.toHaveBeenCalledWith(
      "/api/v1/release/update",
      expect.anything()
    );
  });

  it("updates within 1.x at once, without asking", async () => {
    snapshot.current = {
      updateAvailable: true,
      latestTag: "v1.8.5",
      currentTag: "v1.8.4",
      channel: "stable",
    };
    vi.mocked(api).mockResolvedValue({});
    mount({});
    const { options, preventDefault } = await clickUpdateNow();

    expect(options.description).toBeUndefined();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(screen.queryByTestId("v2-update-confirm")).toBeNull();
    expect(api).toHaveBeenCalledWith("/api/v1/release/update", {
      method: "POST",
      body: JSON.stringify({ tag: "v1.8.5" }),
    });
  });
});

it("accepts the effective v2 background channel on beta builds", async () => {
  snapshot.current.channel = "v2";
  mount({ version: "2.0.0-beta.3" });
  await waitFor(() => expect(toast.info).toHaveBeenCalled());
});

it("rejects an obsolete stable snapshot on beta builds", () => {
  mount({ version: "2.0.0-beta.3" });
  expect(toast.info).not.toHaveBeenCalled();
});
