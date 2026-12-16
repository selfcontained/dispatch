// @vitest-environment jsdom
vi.mock(
  "@/components/app/chat/composer-input",
  () => import("@/test-utils/composer-input")
);
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CHAT_MESSAGE_MAX_CHARS } from "@dispatch/shared";

import { ChatComposer } from "@/components/app/chat/chat-composer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderComposer(
  props: Partial<Parameters<typeof ChatComposer>[0]> = {}
) {
  const onSend = vi.fn(
    async (_text: string, _attachments: unknown[]) => undefined
  );
  render(
    <ChatComposer
      agentId={null}
      onSend={onSend}
      disabledReason={null}
      {...props}
    />
  );
  const input = screen.getByTestId(
    "chat-composer-input"
  ) as HTMLTextAreaElement;
  return { onSend, input };
}

describe("ChatComposer", () => {
  it.each([
    ["open", false],
    ["closed", true],
  ])(
    "when autofocus turns on over a dialog that is %s, takes focus: %s",
    (state, takesFocus) => {
      const view = (autoFocus: boolean) => (
        <>
          <div role="dialog" data-state={state}>
            <textarea data-testid="dialog-note" />
          </div>
          <ChatComposer
            agentId={null}
            onSend={vi.fn()}
            disabledReason={null}
            autoFocus={autoFocus}
          />
        </>
      );
      const { rerender } = render(view(false));
      screen.getByTestId("dialog-note").focus();

      // What a resize across the mobile breakpoint does.
      rerender(view(true));
      expect(document.activeElement).toBe(
        screen.getByTestId(takesFocus ? "chat-composer-input" : "dialog-note")
      );
    }
  );

  it("keeps sending usable when ID creation throws, then retries", async () => {
    const { onSend, input } = renderComposer();
    const random = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementationOnce(() => {
        throw new Error("Random source unavailable");
      });
    fireEvent.change(input, { target: { value: "keep this draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("keep this draft");
    expect(screen.getByTestId("chat-composer-error").textContent).toContain(
      "Random source unavailable"
    );
    expect(
      (screen.getByTestId("chat-composer-send") as HTMLButtonElement).disabled
    ).toBe(false);
    random.mockRestore();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith("keep this draft", [])
    );
    expect(input.value).toBe("");
  });

  it("sends on Enter and clears the input once the send succeeds", async () => {
    const { onSend, input } = renderComposer();
    fireEvent.change(input, { target: { value: "  hello  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("hello", []);
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("keeps a draft typed while the previous send was pending", async () => {
    let resolve!: () => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolve = res;
        })
    );
    render(
      <ChatComposer agentId={null} onSend={onSend} disabledReason={null} />
    );
    const input = screen.getByTestId(
      "chat-composer-input"
    ) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "first" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("first", []);
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "second draft" } });
    await act(async () => {
      resolve();
    });
    expect(input.value).toBe("second draft");

    // The new draft sends normally once the first has settled.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenLastCalledWith("second draft", []);
  });

  it("keeps the draft and shows the error when the send fails", async () => {
    let reject!: (err: Error) => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((_resolve, rej) => {
          reject = rej;
        })
    );
    render(
      <ChatComposer agentId={null} onSend={onSend} disabledReason={null} />
    );
    const input = screen.getByTestId(
      "chat-composer-input"
    ) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "important" } });
    fireEvent.keyDown(input, { key: "Enter" });
    // In flight: the composer clears and a second Enter does not double-send.
    expect(input.value).toBe("");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => {
      reject(new Error("Agent has no terminal"));
    });
    expect(input.value).toBe("important");
    const error = screen.getByTestId("chat-composer-error");
    expect(error.textContent).toContain("Agent has no terminal");
    // The draft survived, so a retry is on offer.
    expect(error.textContent).toContain("press Enter to try again");
    expect(error.getAttribute("data-retryable")).toBe("true");

    // Retrying clears the error and sends the same draft again.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenLastCalledWith("important", []);
    expect(screen.queryByTestId("chat-composer-error")).toBeNull();
  });

  it("restores a failed post alongside text typed while it was pending", async () => {
    let reject!: (err: Error) => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((_resolve, rej) => {
          reject = rej;
        })
    );
    const { input } = renderComposer({ onSend });
    fireEvent.change(input, { target: { value: "first message" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "next message" } });
    await act(async () => reject(new Error("Connection failed")));
    expect(input.value).toBe("first message\n\nnext message");
    expect(screen.getByTestId("chat-composer-error").textContent).toContain(
      "Connection failed"
    );
  });

  it("blocks an oversized restored text draft until it is shortened", async () => {
    let reject!: (error: Error) => void;
    const onSend = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, rej) => {
            reject = rej;
          })
      )
      .mockResolvedValue(undefined);
    const { input } = renderComposer({ onSend });
    fireEvent.change(input, { target: { value: "old" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const next = "n".repeat(CHAT_MESSAGE_MAX_CHARS);
    fireEvent.change(input, { target: { value: next } });
    await act(async () => reject(new Error("Connection failed")));
    expect(input.value).toBe("old\n\n" + next);
    expect(screen.getByTestId("chat-composer-error").textContent).toContain(
      "Shorten the message by 5 characters"
    );
    expect(
      screen.getByTestId("chat-composer-error").getAttribute("data-retryable")
    ).not.toBe("true");
    expect(
      (screen.getByTestId("chat-composer-send") as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: next } });
    expect(
      (screen.getByTestId("chat-composer-send") as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("preserves queued delivery on the advertised Enter retry, then resets after success", async () => {
    const onSend = vi
      .fn<Parameters<typeof ChatComposer>[0]["onSend"]>()
      .mockRejectedValueOnce(new Error("Temporarily unavailable"))
      .mockResolvedValue(undefined);
    const { input } = renderComposer({ onSend, canQueue: true });
    fireEvent.change(input, { target: { value: "later" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, shiftKey: true });
    const error = await screen.findByTestId("chat-composer-error");
    expect(error.textContent).toContain("press Enter to queue again");
    expect(input.value).toBe("later");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenNthCalledWith(1, "later", [], {
      delivery: "queue",
    });
    expect(onSend).toHaveBeenNthCalledWith(2, "later", [], {
      delivery: "queue",
    });
    await waitFor(() => expect(input.value).toBe(""));

    fireEvent.change(input, { target: { value: "new message" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenLastCalledWith("new message", []);
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("sends an edited draft Automatically after a failed queued send", async () => {
    const onSend = vi
      .fn<Parameters<typeof ChatComposer>[0]["onSend"]>()
      .mockRejectedValueOnce(new Error("Temporarily unavailable"))
      .mockResolvedValue(undefined);
    const { input } = renderComposer({ onSend, canQueue: true });
    fireEvent.change(input, { target: { value: "later" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, shiftKey: true });
    await screen.findByTestId("chat-composer-error");

    fireEvent.change(input, { target: { value: "urgent instead" } });
    expect(screen.getByTestId("chat-composer-error").textContent).not.toContain(
      "queue again"
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenLastCalledWith("urgent instead", []);
  });

  it("rests as one line on mobile when empty, enabled or disabled", () => {
    // index.css collapses [data-mobile-idle] under 768px until focus.
    renderComposer();
    expect(
      screen.getByTestId("chat-composer").getAttribute("data-mobile-idle")
    ).toBe("true");
    cleanup();
    renderComposer({
      disabledReason: "The agent is not running. Start it to send messages.",
    });
    expect(
      screen.getByTestId("chat-composer").getAttribute("data-mobile-idle")
    ).toBe("true");
    cleanup();
    const { input } = renderComposer();
    fireEvent.change(input, { target: { value: "a draft" } });
    expect(
      screen.getByTestId("chat-composer").hasAttribute("data-mobile-idle")
    ).toBe(false);
  });

  it("does not send on Shift+Enter", () => {
    const { onSend, input } = renderComposer();
    fireEvent.change(input, { target: { value: "line one" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("line one");
  });

  it("does not send an empty or whitespace-only message", () => {
    const { onSend, input } = renderComposer();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(
      (screen.getByTestId("chat-composer-send") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("leaves an in-progress IME composition alone", () => {
    const { onSend, input } = renderComposer();
    fireEvent.change(input, { target: { value: "日本" } });
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "isComposing", { value: true });
    input.dispatchEvent(event);
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("日本");
  });

  it.each([{}, { shiftKey: true, ctrlKey: true }])(
    "keeps the entire draft when composition confirmation reports keyCode 229: %j",
    async (modifiers) => {
      const { onSend, input } = renderComposer();
      const text = "Entire unsent message composed on the keyboard";
      fireEvent.change(input, { target: { value: text } });
      await act(async () => {
        fireEvent.keyDown(input, {
          key: "Enter",
          keyCode: 229,
          isComposing: false,
          ...modifiers,
        });
      });
      expect(onSend).not.toHaveBeenCalled();
      expect(input.value).toBe(text);
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
      });
      expect(onSend).toHaveBeenCalledWith(text, []);
      expect(input.value).toBe("");
    }
  );

  it("sends from the button too", async () => {
    const { onSend, input } = renderComposer();
    fireEvent.change(input, { target: { value: "go" } });
    fireEvent.click(screen.getByTestId("chat-composer-send"));
    expect(onSend).toHaveBeenCalledWith("go", []);
    await waitFor(() => expect(input.value).toBe(""));
  });

  it.each(["The agent is not running.", "Loading the chat…"])(
    "uses the disabled reason as the placeholder: %s",
    (disabledReason) => {
      const { onSend, input } = renderComposer({
        disabledReason,
      });
      expect(input.disabled).toBe(true);
      expect(input.placeholder).toBe(disabledReason);
      expect(screen.queryByTestId("chat-composer-disabled-reason")).toBeNull();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSend).not.toHaveBeenCalled();
    }
  );

  it("keeps a disabled explanation visible for a retained draft and restores editing", () => {
    const onSend = vi.fn();
    const view = render(
      <ChatComposer agentId={null} onSend={onSend} disabledReason={null} />
    );
    const input = screen.getByTestId(
      "chat-composer-input"
    ) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    view.rerender(
      <ChatComposer
        agentId={null}
        onSend={onSend}
        disabledReason="The agent is not running."
      />
    );
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("Keep this draft");
    expect(
      screen.getByTestId("chat-composer-disabled-reason").textContent
    ).toBe("The agent is not running.");
    view.rerender(
      <ChatComposer agentId={null} onSend={onSend} disabledReason={null} />
    );
    expect(input.disabled).toBe(false);
    expect(input.value).toBe("Keep this draft");
    expect(input.placeholder).toBe("Message the agent…");
    expect(screen.queryByTestId("chat-composer-disabled-reason")).toBeNull();
  });

  it("lets a draft be written while waiting, and sends once the wait clears", async () => {
    const onSend = vi.fn(
      async (_text: string, _attachments: unknown[]) => undefined
    );
    const waitReason = "The agent is starting up.";
    const view = render(
      <ChatComposer
        agentId={null}
        onSend={onSend}
        disabledReason={null}
        waitReason={waitReason}
      />
    );
    const input = screen.getByTestId(
      "chat-composer-input"
    ) as HTMLTextAreaElement;
    const send = screen.getByTestId("chat-composer-send") as HTMLButtonElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: "early thought" } });
    expect(send.disabled).toBe(true);
    // The wait holds Send without a hint line beneath the composer.
    expect(screen.queryByTestId("chat-composer-wait-reason")).toBeNull();
    expect(screen.queryByText(waitReason)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("early thought");

    view.rerender(
      <ChatComposer agentId={null} onSend={onSend} disabledReason={null} />
    );
    expect(send.disabled).toBe(false);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("early thought", []);
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("keeps the input usable but holds the button while a send is in flight", () => {
    const { input } = renderComposer({ sending: true });
    fireEvent.change(input, { target: { value: "next" } });
    expect(input.disabled).toBe(false);
    expect(
      (screen.getByTestId("chat-composer-send") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it.each(["metaKey", "ctrlKey"])(
    "queues with %s + Shift + Enter while busy",
    async (modifier) => {
      const { input, onSend } = renderComposer({ canQueue: true });
      fireEvent.change(input, { target: { value: "urgent" } });
      fireEvent.keyDown(input, {
        key: "Enter",
        shiftKey: true,
        [modifier]: true,
      });
      expect(onSend).toHaveBeenCalledWith("urgent", [], { delivery: "queue" });
      await waitFor(() => expect(input.value).toBe(""));
    }
  );

  it("sends on Enter while busy and keeps Shift+Enter for newlines", async () => {
    const { input, onSend } = renderComposer({ canQueue: true });
    fireEvent.change(input, { target: { value: "later" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("later", []);
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("uses a normal send for the shortcut when idle", async () => {
    const { input, onSend } = renderComposer();
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true, shiftKey: true });
    expect(onSend).toHaveBeenCalledWith("hello", []);
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("does not queue during an in-flight send", () => {
    const { input, onSend } = renderComposer({
      canQueue: true,
      sending: true,
    });
    fireEvent.change(input, { target: { value: "wait" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true, shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("ChatComposer @mentions", () => {
  const mentionables = [
    { id: "agt_1", name: "orchestrator", seat: 1 },
    { id: "agt_2", name: "reviewer", seat: 2 },
    { id: "agt_3", name: "builder", seat: 3 },
  ];
  const type = (input: HTMLTextAreaElement, value: string) => {
    fireEvent.change(input, {
      target: { value, selectionStart: value.length },
    });
  };

  it("announces the recipients, following mentions and restoring defaults", () => {
    const { input } = renderComposer({
      mentionables,
      // Defaults can come from the server without seat metadata.
      defaultRecipients: [{ id: "agt_1", name: "orchestrator" }],
    });
    const routing = screen.getByTestId("chat-composer-routing");
    // No visible To: row; a live region still says who the message goes to.
    expect(routing.className).toContain("sr-only");
    expect(routing.getAttribute("aria-live")).toBe("polite");
    expect(screen.queryByTestId("chat-composer-recipient")).toBeNull();
    expect(routing.textContent).toBe("To: orchestrator");
    type(input, "@reviewer @builder @reviewer check this");
    expect(routing.textContent).toBe("To: reviewer, builder");
    type(input, "plain message");
    expect(routing.textContent).toBe("To: orchestrator");
  });

  it("opens the picker on @, filters as you type, and Enter inserts the name instead of sending", async () => {
    const { onSend, input } = renderComposer({ mentionables });
    expect(screen.queryByTestId("mention-picker")).toBeNull();
    type(input, "@");
    expect(screen.getAllByTestId("mention-option")).toHaveLength(3);
    type(input, "@rev");
    const options = screen.getAllByTestId("mention-option");
    expect(options).toHaveLength(1);
    expect(options[0]!.textContent).toContain("reviewer");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => expect(input.value).toBe("@reviewer "));
    expect(screen.queryByTestId("mention-picker")).toBeNull();
    type(input, "@reviewer look at this");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toBe("@reviewer look at this");
  });

  it("matches a seat number, moves with the arrows, and Escape closes it", () => {
    const { input } = renderComposer({ mentionables });
    type(input, "@3");
    expect(screen.getAllByTestId("mention-option")).toHaveLength(1);
    expect(screen.getByTestId("mention-option").textContent).toContain(
      "builder"
    );
    type(input, "@");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const options = screen.getAllByTestId("mention-option");
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("mention-picker")).toBeNull();
  });

  it("shows no picker without mentionables", () => {
    const { input } = renderComposer();
    type(input, "@rev");
    expect(screen.queryByTestId("mention-picker")).toBeNull();
  });
});

describe("ChatComposer toolbar pickers", () => {
  const mentionables = [{ id: "agt_review", name: "reviewer", seat: 2 }];
  const slashCommands = [
    { name: "review", description: "Review changes", source: "agent" as const },
    { name: "model", description: "Choose model", source: "dispatch" as const },
  ];

  it("inserts a mention at the saved cursor and preserves the rest of the draft", async () => {
    const { input, onSend } = renderComposer({ mentionables });
    fireEvent.change(input, { target: { value: "Ask to review" } });
    input.setSelectionRange(3, 3);
    fireEvent.click(screen.getByTestId("chat-composer-mention-button"));
    await waitFor(() => expect(input.selectionStart).toBe(5));
    expect(input.value).toBe("Ask @ to review");
    fireEvent.click(screen.getByTestId("mention-option"));
    await waitFor(() => expect(input.value).toBe("Ask @reviewer to review"));
    expect(document.activeElement).toBe(input);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("reopens a dismissed mention query without adding a second @", async () => {
    const { input } = renderComposer({ mentionables });
    fireEvent.change(input, { target: { value: "@rev", selectionStart: 4 } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.click(screen.getByTestId("chat-composer-mention-button"));
    await waitFor(() =>
      expect(screen.getByTestId("mention-picker")).toBeTruthy()
    );
    expect(input.value).toBe("@rev");
  });

  it("disables the mention picker when there are no agents, with no slash button", () => {
    const { input } = renderComposer({ slashCommands });
    expect(
      (screen.getByTestId("chat-composer-mention-button") as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(screen.queryByTestId("chat-composer-command-button")).toBeNull();
    expect(input.value).toBe("");
  });
});

describe("ChatComposer slash commands", () => {
  const slashCommands = [
    { name: "skills", description: "List skills", source: "agent" as const },
    { name: "review", description: "Review changes", source: "agent" as const },
    { name: "model", description: "Choose model", source: "dispatch" as const },
  ];

  it("filters advertised commands and inserts the selected command before sending", async () => {
    const { input, onSend } = renderComposer({ slashCommands });
    fireEvent.change(input, { target: { value: "/ski", selectionStart: 4 } });
    expect(screen.getAllByTestId("slash-option")).toHaveLength(1);
    expect(screen.getByTestId("slash-option").textContent).toContain("/skills");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("/skills ");
    fireEvent.change(input, {
      target: { value: "/skills list", selectionStart: 12 },
    });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith("/skills list", [])
    );
  });

  it("can consume a Dispatch command locally and dismiss the menu", () => {
    const onDispatchCommand = vi.fn(() => true);
    const { input, onSend } = renderComposer({
      slashCommands,
      onDispatchCommand,
    });
    fireEvent.change(input, { target: { value: "/mo", selectionStart: 3 } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onDispatchCommand).toHaveBeenCalledWith("model");
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "/re", selectionStart: 3 } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("slash-picker")).toBeNull();
  });

  it("consumes a bare Dispatch command synchronously on submit without calling onSend", () => {
    const onDispatchCommand = vi.fn(() => true);
    const { input, onSend } = renderComposer({
      slashCommands: [{ name: "usage", source: "dispatch" }],
      onDispatchCommand,
    });
    input.focus();
    fireEvent.change(input, { target: { value: "/usage", selectionStart: 6 } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("slash-picker")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onDispatchCommand).toHaveBeenCalledTimes(1);
    expect(onDispatchCommand).toHaveBeenCalledWith("usage");
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "/usage", selectionStart: 6 } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.click(screen.getByTestId("chat-composer-send"));
    expect(onDispatchCommand).toHaveBeenCalledTimes(2);
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("");
  });

  it("opens again after Escape when the draft is deleted and retyped", () => {
    const { input } = renderComposer({ slashCommands });
    fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
    expect(screen.getByTestId("slash-picker")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("slash-picker")).toBeNull();
    fireEvent.change(input, { target: { value: "", selectionStart: 0 } });
    fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
    expect(screen.getByTestId("slash-picker")).toBeTruthy();
  });

  it("connects the focused field to the active suggestion", () => {
    const { input } = renderComposer({ slashCommands });
    fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
    const list = screen.getByTestId("slash-picker");
    const options = screen.getAllByTestId("slash-option");
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    expect(input.getAttribute("aria-controls")).toBe(list.id);
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0]!.id);
    expect(options[0]!.tabIndex).toBe(-1);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(options[1]!.id);
  });

  it.each([
    ["mcp", "file"],
    ["mcp", "link"],
    ["usage", "file"],
    ["usage", "link"],
  ] as const)(
    "blocks bare local /%s with a %s before upload or send",
    (command, kind) => {
      const uploadFile = vi.fn();
      const { input, onSend } = renderComposer({
        slashCommands: [{ name: command, source: "dispatch" }],
        uploadFile,
      });
      if (kind === "file") {
        fireEvent.change(screen.getByTestId("chat-composer-file-input"), {
          target: {
            files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
          },
        });
      } else {
        fireEvent.paste(input, {
          clipboardData: {
            files: [],
            items: [],
            getData: (type: string) =>
              type === "text/plain" ? "https://example.com/spec" : "",
          },
        });
      }
      const bare = `/${command}`;
      fireEvent.change(input, {
        target: { value: bare, selectionStart: bare.length },
      });
      const send = screen.getByTestId(
        "chat-composer-send"
      ) as HTMLButtonElement;
      expect(send.disabled).toBe(true);
      expect(
        screen.getByTestId("chat-composer-slash-hint").textContent
      ).toContain("Remove attachments");
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(send);
      expect(uploadFile).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
      expect(input.value).toBe(bare);
      expect(
        screen.getByRole("button", {
          name: kind === "file" ? "Remove notes.txt" : /Remove.*example.com/,
        })
      ).toBeTruthy();
      const withArgs = `${bare} status`;
      fireEvent.change(input, {
        target: { value: withArgs, selectionStart: withArgs.length },
      });
      expect(send.disabled).toBe(false);
    }
  );

  it("does not offer or send an agent command with an attachment or mention", () => {
    const { input, onSend } = renderComposer({
      slashCommands,
      mentionables: [{ id: "agt_1", name: "builder", seat: 1 }],
    });
    const fileInput = screen.getByTestId("chat-composer-file-input");
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      },
    });
    fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
    expect(screen.queryByTestId("slash-picker")).toBeNull();
    fireEvent.change(input, {
      target: { value: "/skills", selectionStart: 7 },
    });
    expect(screen.queryByTestId("slash-picker")).toBeNull();
    expect(
      screen.getByTestId("chat-composer-slash-hint").textContent
    ).toContain("Remove attachments");
    expect(
      (screen.getByTestId("chat-composer-send") as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    fireEvent.change(input, {
      target: { value: "/skills @builder", selectionStart: 16 },
    });
    expect(
      screen.getByTestId("chat-composer-slash-hint").textContent
    ).toContain("Remove agent mentions");
    expect(
      (screen.getByTestId("chat-composer-send") as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("leaves Shift+Enter and Shift+Tab to normal textarea behavior", () => {
    const { input, onSend } = renderComposer({ slashCommands });
    fireEvent.change(input, { target: { value: "/ski", selectionStart: 4 } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(input.value).toBe("/ski");
    expect(screen.getByTestId("slash-picker")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("ChatComposer delivery", () => {
  const recipients = [
    { id: "a", name: "Builder" },
    { id: "b", name: "Reviewer" },
  ];

  it("sends Automatic delivery with no timing control, even while it can queue", async () => {
    const { input, onSend } = renderComposer({
      canQueue: true,
      defaultRecipients: recipients,
      mentionables: recipients,
    });
    expect(screen.queryByTestId("chat-composer-delivery")).toBeNull();
    expect(screen.queryByRole("button", { name: /Message timing/ })).toBeNull();
    fireEvent.change(input, { target: { value: "follow-up" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("follow-up", []);
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("retries a failed queued send as a queue from the send button too", async () => {
    const onSend = vi
      .fn<Parameters<typeof ChatComposer>[0]["onSend"]>()
      .mockRejectedValueOnce(new Error("Try later"))
      .mockResolvedValue(undefined);
    const { input } = renderComposer({
      onSend,
      canQueue: true,
      defaultRecipients: [recipients[0]!],
    });
    fireEvent.change(input, { target: { value: "later" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true, shiftKey: true });
    expect(
      (await screen.findByTestId("chat-composer-error")).textContent
    ).toContain("press Enter to queue again");
    fireEvent.click(screen.getByTestId("chat-composer-send"));
    expect(onSend).toHaveBeenNthCalledWith(2, "later", [], {
      delivery: "queue",
    });
    await waitFor(() => expect(input.value).toBe(""));
  });

  it("words a failed Automatic send's retry as trying again", async () => {
    const onSend = vi
      .fn<Parameters<typeof ChatComposer>[0]["onSend"]>()
      .mockRejectedValueOnce(new Error("Try later"))
      .mockResolvedValue(undefined);
    const { input } = renderComposer({ onSend, canQueue: true });
    fireEvent.change(input, { target: { value: "now" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      (await screen.findByTestId("chat-composer-error")).textContent
    ).toContain("press Enter to try again");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenNthCalledWith(2, "now", []);
    await waitFor(() => expect(input.value).toBe(""));
  });
});
