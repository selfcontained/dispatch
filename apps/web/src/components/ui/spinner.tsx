import { cn } from "@/lib/utils";

/**
 * Work in flight. For a list or pane's first load use a Skeleton; a pending
 * Button shows its own.
 * The track stays fixed while the dash moves along the same circle.
 */
export function Spinner({
  label,
  className,
}: {
  /** Set it where nothing nearby says what is happening. */
  label?: string;
  className?: string;
}): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn("size-icon-md shrink-0", className)}
    >
      <circle cx="12" cy="12" r="9" opacity="0.25" />
      <circle
        cx="12"
        cy="12"
        r="9"
        pathLength="100"
        strokeDasharray="25 75"
        strokeLinecap="round"
        className="dispatch-spinner-arc"
      />
    </svg>
  );
}
