import {
  forwardRef,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AnimatePresence,
  motion,
  useReducedMotion,
  useIsPresent,
} from "framer-motion";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

/** Shared position indicator. Navigation remains owned by each wizard. */
export function WizardProgress({
  labels,
  step,
  label,
  compactOnMobile = false,
}: {
  labels: string[];
  step: number;
  label: string;
  compactOnMobile?: boolean;
}) {
  const reduced = useReducedMotion();
  return (
    <ol aria-label={label} className="flex items-start gap-3 py-2">
      {labels.map((text, index) => (
        <li
          key={text}
          aria-current={step === index + 1 ? "step" : undefined}
          className="flex min-w-0 flex-1 items-center gap-2"
        >
          <motion.span
            className={cn(
              "relative flex size-6 shrink-0 items-center justify-center rounded-full text-body-sm",
              step === index + 1
                ? "bg-primary text-primary-foreground"
                : step > index + 1
                  ? "bg-surface-selected text-primary"
                  : "bg-muted text-muted-foreground"
            )}
            initial={false}
            animate={{
              scale: !reduced && step === index + 1 ? [1, 1.08, 1] : 1,
            }}
            transition={{ duration: 0.24, ease: "easeOut" }}
          >
            <span
              className={cn(
                "absolute inset-0 flex items-center justify-center transition-opacity duration-150 motion-reduce:transition-none",
                step > index + 1 ? "opacity-0" : "opacity-100"
              )}
              aria-hidden={step > index + 1}
            >
              {index + 1}
            </span>
            <span
              className={cn(
                "absolute inset-0 flex items-center justify-center transition-opacity duration-150 motion-reduce:transition-none",
                step > index + 1 ? "opacity-100" : "opacity-0"
              )}
              aria-hidden={step <= index + 1}
            >
              <Check className="size-3" aria-label="Complete" />
            </span>
          </motion.span>
          <span
            className={cn(
              "text-body-sm sm:text-body-md",
              compactOnMobile && "max-sm:sr-only",
              step === index + 1
                ? "font-medium text-foreground"
                : "text-muted-foreground"
            )}
          >
            {text}
          </span>
          {index < labels.length - 1 && (
            <span
              className="hidden h-px flex-1 bg-border sm:block"
              aria-hidden="true"
            />
          )}
        </li>
      ))}
    </ol>
  );
}

/** Measure the incoming stage; animate height without scaling its contents. */
export function WizardStage({
  step,
  stageKey = String(step),
  children,
  focusOnArrival = false,
}: {
  step: number;
  stageKey?: string;
  children: ReactNode;
  focusOnArrival?: boolean;
}) {
  const reduced = useReducedMotion();
  const [height, setHeight] = useState<number>();
  const initialKey = useRef(stageKey);
  const previous = useRef({ step, key: stageKey, direction: 1 });
  if (previous.current.key !== stageKey)
    previous.current = {
      step,
      key: stageKey,
      direction:
        step === previous.current.step
          ? 0
          : step > previous.current.step
            ? 1
            : -1,
    };
  const direction = previous.current.direction;
  return (
    <div
      className="relative min-w-0 overflow-hidden focus:outline-none"
      tabIndex={-1}
      style={{
        height: height ?? "auto",
        transition: reduced
          ? "none"
          : "height 300ms cubic-bezier(0.32, 0.72, 0, 1)",
      }}
    >
      <AnimatePresence initial={false} mode="popLayout" custom={direction}>
        <Stage
          key={stageKey}
          reduced={!!reduced}
          direction={direction}
          measure={setHeight}
          focus={focusOnArrival}
          initialStage={initialKey.current === stageKey}
        >
          {children}
        </Stage>
      </AnimatePresence>
    </div>
  );
}
const Stage = forwardRef<
  HTMLElement,
  {
    children: ReactNode;
    reduced: boolean;
    direction: number;
    measure: (height: number) => void;
    focus: boolean;
    initialStage: boolean;
  }
>(function Stage(
  { children, reduced, direction, measure, focus, initialStage },
  forwardedRef
) {
  const present = useIsPresent();
  const ref = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (!present && node.contains(document.activeElement))
      node.parentElement?.focus({ preventScroll: true });
    node.inert = !present;
  }, [present]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => measure(node.getBoundingClientRect().height);
    update();
    if (initialStage && focus)
      (
        node.querySelector<HTMLElement>("input:not([disabled])") ??
        node.querySelector<HTMLElement>("button:not([disabled])")
      )?.focus({ preventScroll: true });
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [measure, initialStage, focus]);
  return (
    <motion.section
      ref={(node) => {
        ref.current = node;
        if (typeof forwardedRef === "function") forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
      }}
      aria-hidden={!present}
      className="min-w-0"
      style={{ willChange: "transform, opacity" }}
      custom={direction}
      variants={{
        enter: { opacity: 1, x: 0 },
        start: {
          opacity: reduced || direction === 0 ? 0 : 0.4,
          x: reduced || direction === 0 ? 0 : `${direction * 100}%`,
        },
        exit: (d: number) => ({
          opacity: reduced || d === 0 ? 0 : 0.4,
          x: reduced || d === 0 ? 0 : `${-d * 100}%`,
        }),
      }}
      initial="start"
      animate="enter"
      exit="exit"
      transition={{ duration: reduced ? 0.15 : 0.3, ease: [0.32, 0.72, 0, 1] }}
      onAnimationComplete={(name) => {
        if (name === "enter" && present && focus)
          (
            ref.current?.querySelector<HTMLElement>("input:not([disabled])") ??
            ref.current?.querySelector<HTMLElement>("button:not([disabled])")
          )?.focus({ preventScroll: true });
      }}
    >
      {children}
    </motion.section>
  );
});
