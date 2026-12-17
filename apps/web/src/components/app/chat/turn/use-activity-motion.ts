import { useLayoutEffect, useRef, useState } from "react";
import { animate, useReducedMotion } from "framer-motion";
import { DURATION } from "./motion";

// Grow the first line together with the feed. Letting the pane start its
// own smooth scroll for each intermediate height makes the card bounce.
export function useLatestRow(visible: boolean, reduced: boolean | null) {
  const row = useRef<HTMLDivElement>(null);
  const previous = useRef(visible);
  useLayoutEffect(() => {
    const first = visible && !previous.current;
    previous.current = visible;
    const el = row.current;
    if (!first || !el || reduced) return;
    const height = el.getBoundingClientRect().height;
    if (!height) return;
    const scroll = el.closest<HTMLElement>("[data-chat-scroll]");
    let follow =
      !!scroll &&
      scroll.scrollHeight - height - scroll.clientHeight - scroll.scrollTop <=
        2;
    const draw = (size: number) => {
      el.style.height = size + "px";
      el.style.opacity = String(size / height);
      if (follow && scroll) scroll.scrollTop = scroll.scrollHeight;
    };
    draw(0);
    const clear = () => {
      el.style.height = "";
      el.style.opacity = "";
    };
    const controls = animate(0, height, {
      duration: DURATION.base,
      ease: "easeInOut",
      onUpdate(size) {
        if (
          scroll &&
          scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 2
        )
          follow = false;
        draw(size);
      },
      onComplete: clear,
    });
    return () => {
      controls.stop();
      clear();
    };
  }, [visible, reduced]);
  return row;
}

type ReadingPosition = { bottom: number; height: number; offset: number };

/** Let only the visible slice of a long transcript unfold. The last line
 * stays by the card, including when closing halfway up the transcript. */
function unfold(
  panel: HTMLElement,
  scroll: HTMLElement,
  marker: HTMLElement,
  before: ReadingPosition,
  closing: boolean,
  finish: () => void
) {
  const inner = panel.firstElementChild as HTMLElement;
  const full = inner.getBoundingClientRect().height;
  const start = Math.min(before.height, scroll.clientHeight);
  // Hold on to the visible part of a finished answer while its lead closes.
  const answer =
    closing && !before.offset
      ? panel.querySelector("[data-answer-start]")
      : null;
  const end = closing
    ? Math.min(start, answer?.getBoundingClientRect().height ?? 0)
    : Math.min(full, scroll.clientHeight);
  const offset = closing ? before.offset : 0;
  const align = () => {
    const delta = marker.getBoundingClientRect().top - before.bottom;
    if (Math.abs(delta) >= 0.5) scroll.scrollTop += delta;
  };
  const draw = (height: number) => {
    panel.style.height = height + "px";
    align();
  };
  const clear = () => {
    panel.style.height = "";
    panel.style.overflow = "";
    inner.style.transform = "";
  };

  panel.style.overflow = "clip";
  if (offset) inner.style.transform = `translateY(${offset}px)`;
  draw(start);
  const release = () => {
    scroll.removeEventListener("wheel", complete);
    scroll.removeEventListener("touchmove", complete);
  };
  const settle = () => {
    release();
    if (!closing) {
      clear();
      align();
    }
    finish();
  };
  const controls = animate(start, end, {
    duration: Math.abs(start - end) > 120 ? DURATION.slow : DURATION.base,
    ease: "easeInOut",
    onUpdate: draw,
    onComplete: settle,
  });
  // Motion's complete() waits for its next tick. Navigation needs the full
  // layout now, with no later scroll adjustment to override the user's jump.
  const complete = () => {
    controls.stop();
    settle();
  };
  scroll.addEventListener("wheel", complete, { passive: true, once: true });
  scroll.addEventListener("touchmove", complete, { passive: true, once: true });
  return {
    complete,
    cancel() {
      release();
      controls.stop();
      clear();
    },
  };
}

/** The transcript is part of the post, above the sticky card. Its end marker
 * stays in normal flow so it can locate the latest paragraph even while the
 * card is pinned. Measure only when the reader opens or closes a disclosure. */
export function useReadingPosition(
  panel: string | null,
  closing: boolean,
  close: () => void
) {
  const dock = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const reveal = useRef<HTMLDivElement>(null);
  const previous = useRef<ReadingPosition | null>(null);
  const finishOpening = useRef<(() => void) | null>(null);
  const [back, setBack] = useState(false);
  const reduced = useReducedMotion();
  function remember() {
    const card = dock.current;
    const scroll = card?.closest<HTMLElement>("[data-chat-scroll]");
    if (!scroll || !card) return;
    const { bottom, top } = card.getBoundingClientRect();
    const box = reveal.current?.getBoundingClientRect();
    const inner = reveal.current?.firstElementChild?.getBoundingClientRect();
    const edge =
      scroll.getBoundingClientRect().bottom -
      parseFloat(getComputedStyle(scroll).paddingBottom || "0");
    // When there isn't a screenful yet, use the end of the feed instead
    // of pinning all the empty space below the last message.
    const feedEnd =
      card.closest('[data-testid="chat-feed"]')?.getBoundingClientRect()
        .bottom ?? edge;
    const inset = Math.max(
      0,
      Math.min(Math.min(feedEnd, edge) - bottom, scroll.clientHeight / 3)
    );
    card.style.setProperty("--activity-inset", inset + "px");
    previous.current = {
      bottom: edge - inset,
      height: box ? Math.max(0, top - box.top) : 0,
      offset: inner ? Math.max(0, inner.bottom - top) : 0,
    };
  }
  useLayoutEffect(() => {
    const card = dock.current,
      marker = end.current;
    const scroll = card?.closest<HTMLElement>("[data-chat-scroll]");
    const before = previous.current;
    previous.current = null;
    if (before && scroll && card && marker && reveal.current && !reduced) {
      const animation = unfold(
        reveal.current,
        scroll,
        marker,
        before,
        closing,
        () => {
          finishOpening.current = null;
          if (closing) close();
        }
      );
      if (!closing) finishOpening.current = animation.complete;
      return () => {
        finishOpening.current = null;
        animation.cancel();
      };
    }
    if (closing) {
      previous.current = before;
      close();
    } else if (before && scroll && marker)
      scroll.scrollTop += marker.getBoundingClientRect().top - before.bottom;
  }, [panel, closing, reduced, close]);
  useLayoutEffect(() => {
    const card = dock.current,
      marker = end.current;
    const scroll = card?.closest<HTMLElement>("[data-chat-scroll]");
    if (!panel || !scroll || !card || !marker) return;
    const transcript = reveal.current;
    const measure = () => {
      const rect = card.getBoundingClientRect();
      const view = scroll.getBoundingClientRect();
      if (transcript) {
        // The dock stays visible while the transcript scrolls. End its
        // painted area at the dock so later paragraphs never appear below
        // the controls or through their padding.
        const overlap = Math.max(
          0,
          transcript.getBoundingClientRect().bottom - rect.top
        );
        transcript.style.clipPath = `inset(0 0 ${overlap}px 0)`;
      }
      const pinned = marker.getBoundingClientRect().top - rect.bottom > 24;
      setBack(pinned);
      card.toggleAttribute(
        "data-activity-pinned",
        pinned && rect.bottom > view.top && rect.top < view.bottom
      );
    };
    measure();
    scroll.addEventListener("scroll", measure);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(measure)
        : undefined;
    if (card.parentElement) observer?.observe(card.parentElement);
    // Earlier messages can move this turn without resizing the turn itself.
    const feed = card.closest('[data-testid="chat-feed"]');
    if (feed) observer?.observe(feed);
    observer?.observe(scroll);
    return () => {
      card.removeAttribute("data-activity-pinned");
      transcript?.style.removeProperty("clip-path");
      scroll.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [panel]);
  function jump() {
    finishOpening.current?.();
    const card = dock.current,
      marker = end.current;
    const scroll = card?.closest<HTMLElement>("[data-chat-scroll]");
    if (!scroll || !card || !marker) return;
    const header = scroll
      .closest('[data-testid="chat-pane"]')
      ?.querySelector<HTMLElement>('[data-testid="request-context-overlay"]');
    const top =
      scroll.getBoundingClientRect().top + (header?.offsetHeight ?? 0);
    const post =
      card.closest('[data-testid="chat-message"]') ?? card.parentElement!;
    const result = card.parentElement?.querySelector("[data-answer-start]");
    const distance = back
      ? Math.min(
          marker.getBoundingClientRect().top -
            card.getBoundingClientRect().bottom,
          result ? result.getBoundingClientRect().top - top - 4 : Infinity
        )
      : post.getBoundingClientRect().top - top - 4;
    scroll.scrollTo({
      top: scroll.scrollTop + distance,
      behavior: reduced ? "instant" : "smooth",
    });
  }
  return { dock, end, reveal, remember, back, jump, reduced };
}
