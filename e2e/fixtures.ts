import {
  test as base,
  type APIRequestContext,
  type BrowserContext,
  type BrowserContextOptions,
} from "@playwright/test";
import { authHeaders, setNotificationOwners } from "./helpers";

export { expect } from "@playwright/test";
export type {
  APIRequestContext,
  Locator,
  Page,
  Response,
} from "@playwright/test";

async function isolateNotifications(
  context: BrowserContext,
  owners: Set<string>,
  projects: Set<string>,
  request: APIRequestContext
): Promise<void> {
  await context.exposeBinding(
    "__e2eOwnsNotification",
    async (_, agentId: string) => {
      // Tool-launched children belong to the same journey as their parent.
      const visited = new Set<string>();
      while (!visited.has(agentId)) {
        if (owners.has(agentId)) return true;
        visited.add(agentId);
        const response = await request.get(`/api/v1/agents/${agentId}`, {
          headers: authHeaders(),
        });
        if (!response.ok()) return false;
        const body = (await response.json()) as {
          agent: { parentAgentId?: string | null; projectId?: string | null };
        };
        if (body.agent.projectId && projects.has(body.agent.projectId))
          return true;
        if (!body.agent.parentAgentId) return false;
        agentId = body.agent.parentAgentId;
      }
      return false;
    }
  );
  await context.addInitScript(() => {
    const decisions: Array<{ agentId: string; allowed: boolean }> = [];
    Object.assign(window, { __e2eNotificationDecisions: decisions });
    const NativeEventSource = window.EventSource;
    // The shared server broadcasts attention to every page, including pages
    // in other workers. Filter only agent notifications, before the app's SSE
    // handler runs. All other events and this test's own toasts stay real.
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        const accepted = new WeakSet<Event>();
        this.addEventListener("message", (event: MessageEvent<string>) => {
          if (accepted.has(event)) return;
          let payload: { type?: string; agentId?: string };
          try {
            payload = JSON.parse(event.data);
          } catch {
            return;
          }
          if (
            payload.type !== "attention.toast" &&
            payload.type !== "notification"
          )
            return;
          event.stopImmediatePropagation();
          const owns = (
            window as unknown as {
              __e2eOwnsNotification: (id: string) => Promise<boolean>;
            }
          ).__e2eOwnsNotification;
          void owns(payload.agentId ?? "").then((allowed) => {
            if (allowed) {
              // stopImmediatePropagation survives redispatch in Chromium.
              // Deliver a fresh event so owned notifications reach the app.
              const delivered = new MessageEvent("message", {
                data: event.data,
                origin: event.origin,
                lastEventId: event.lastEventId,
              });
              accepted.add(delivered);
              this.dispatchEvent(delivered);
            }
            // Written after delivery so absence assertions can wait until an
            // asynchronous foreign-agent lookup has actually been handled.
            decisions.push({ agentId: payload.agentId ?? "", allowed });
          });
        });
      }
    };
  });
}

type Fixtures = {
  notificationOwners: Set<string>;
  notificationProjects: Set<string>;
  newAppContext: (options?: BrowserContextOptions) => Promise<BrowserContext>;
};

export const test = base.extend<Fixtures>({
  notificationOwners: [
    async ({}, use) => {
      const owners = new Set<string>();
      setNotificationOwners(owners);
      try {
        await use(owners);
      } finally {
        setNotificationOwners(undefined);
      }
    },
    { auto: true },
  ],
  notificationProjects: async ({}, use) => {
    await use(new Set<string>());
  },
  context: async (
    { context, notificationOwners, notificationProjects, request },
    use
  ) => {
    await isolateNotifications(
      context,
      notificationOwners,
      notificationProjects,
      request
    );
    await use(context);
  },
  // Device-emulation tests create contexts explicitly; cover those too.
  newAppContext: async (
    { browser, notificationOwners, notificationProjects, request },
    use
  ) => {
    const contexts: BrowserContext[] = [];
    await use(async (options) => {
      const context = await browser.newContext(options);
      contexts.push(context);
      await isolateNotifications(
        context,
        notificationOwners,
        notificationProjects,
        request
      );
      return context;
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

/** Resolves only after the fixture has delivered or rejected this event. */
export async function waitForNotificationDecision(
  page: import("@playwright/test").Page,
  agentId: string
): Promise<boolean> {
  const decision = await page.waitForFunction((id) => {
    const decisions = (
      window as unknown as {
        __e2eNotificationDecisions: Array<{
          agentId: string;
          allowed: boolean;
        }>;
      }
    ).__e2eNotificationDecisions;
    return decisions.find((entry) => entry.agentId === id);
  }, agentId);
  return (await decision.jsonValue()).allowed;
}
