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

const READER_SCROLL_EPSILON = 1;

type ReadingPosition = {
  bottom: number;
  height: number;
  scrollTop: number;
  atEnd: boolean;
};

/** Let only the visible slice of a long transcript unfold. The last line
 * stays by the card, including when closing halfway up the transcript. */
function unfold(
  panel: HTMLElement,
  scroll: HTMLElement,
  marker: HTMLElement,
  before: ReadingPosition,
  closing: boolean,
  fromEnd: boolean,
  finish: () => void
) {
  const full = panel.getBoundingClientRect().height;
  const start = Math.min(before.height, scroll.clientHeight);
  const answer = closing ? panel.querySelector("[data-answer-start]") : null;
  const end = closing
    ? Math.min(start, answer?.getBoundingClientRect().height ?? 0)
    : Math.min(full, scroll.clientHeight);
  const align = () => {
    const delta = marker.getBoundingClientRect().top - before.bottom;
    if (Math.abs(delta) >= 0.5) scroll.scrollTop += delta;
  };
  const draw = (height: number) => {
    panel.style.height = height + "px";
    panel.scrollTop = closing
      ? before.atEnd
        ? panel.scrollHeight
        : before.scrollTop
      : fromEnd
        ? panel.scrollHeight
        : 0;
    align();
  };
  const clear = () => {
    panel.style.height = "";
    panel.style.overflow = "";
  };

  panel.style.overflow = "hidden";
  draw(start);
  const release = () => {
    scroll.removeEventListener("wheel", complete);
    scroll.removeEventListener("touchmove", complete);
  };
  const settle = () => {
    release();
    if (!closing) {
      clear();
      panel.scrollTop = fromEnd ? panel.scrollHeight : 0;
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

/** Keep the bounded reader and its controls together in normal chat flow.
 * Only the transcript scrolls while reading earlier progress. */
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
  const [canScroll, setCanScroll] = useState(false);
  const reduced = useReducedMotion();
  function remember() {
    const card = dock.current;
    const scroll = card?.closest<HTMLElement>("[data-chat-scroll]");
    if (!scroll || !card) return;
    const { bottom, top } = card.getBoundingClientRect();
    const box = reveal.current?.getBoundingClientRect();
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
    previous.current = {
      bottom: edge - inset,
      height: box ? Math.max(0, top - box.top) : 0,
      scrollTop: reveal.current?.scrollTop ?? 0,
      atEnd:
        !reveal.current ||
        reveal.current.scrollHeight -
          reveal.current.clientHeight -
          reveal.current.scrollTop <=
          READER_SCROLL_EPSILON,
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
        panel === "text",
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
    const transcript = reveal.current;
    if (!panel || !transcript) return;
    let following = true;
    const measure = () => {
      following =
        transcript.scrollHeight -
          transcript.clientHeight -
          transcript.scrollTop <=
        READER_SCROLL_EPSILON;
      setBack(!following);
      setCanScroll(
        transcript.scrollHeight >
          transcript.clientHeight + READER_SCROLL_EPSILON
      );
    };
    const resize = () => {
      if (following) transcript.scrollTop = transcript.scrollHeight;
      measure();
    };
    transcript.scrollTop = panel === "text" ? transcript.scrollHeight : 0;
    measure();
    transcript.addEventListener("scroll", measure);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(resize)
        : undefined;
    observer?.observe(transcript);
    if (transcript.firstElementChild)
      observer?.observe(transcript.firstElementChild);
    return () => {
      transcript.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [panel]);
  function jump() {
    finishOpening.current?.();
    const reader = reveal.current;
    if (!reader) return;
    const answer = reader.querySelector("[data-answer-start]");
    const scroll = reader.closest<HTMLElement>("[data-chat-scroll]");
    if (scroll) {
      const overlay = scroll
        .closest('[data-testid="chat-pane"]')
        ?.querySelector<HTMLElement>('[data-testid="request-context-overlay"]');
      const viewport = scroll.getBoundingClientRect();
      const visibleTop = viewport.top + (overlay?.offsetHeight ?? 0) + 4;
      const readerTop = reader.getBoundingClientRect().top;
      if (readerTop < visibleTop || readerTop >= viewport.bottom) {
        scroll.scrollTo?.({
          top: scroll.scrollTop + readerTop - visibleTop,
          behavior: reduced ? "instant" : "smooth",
        });
      }
    }
    reader.scrollTo({
      top: !back
        ? 0
        : answer
          ? answer.getBoundingClientRect().top -
            reader.getBoundingClientRect().top +
            reader.scrollTop
          : reader.scrollHeight,
      behavior: reduced ? "instant" : "smooth",
    });
  }
  return { dock, end, reveal, remember, back, canScroll, jump, reduced };
}
