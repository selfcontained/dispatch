import { Database, GitMerge, History, type LucideIcon } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { v2UpdateFacts } from "./release-utils";

const FACTS: Array<{ icon: LucideIcon; text: string }> = [
  { icon: Database, text: v2UpdateFacts.database },
  { icon: GitMerge, text: v2UpdateFacts.projects },
  { icon: History, text: v2UpdateFacts.backup },
];

/** What updating onto v2 does, one row per fact. */
export function V2UpdateFacts(): JSX.Element {
  return (
    <ul className="space-y-2" data-testid="v2-update-facts">
      {FACTS.map(({ icon: Icon, text }) => (
        <li key={text} className="flex items-start gap-2.5 text-body-md">
          <Icon
            aria-hidden
            className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
          />
          <span>{text}</span>
        </li>
      ))}
    </ul>
  );
}

type V2UpdateConfirmDialogProps = {
  /** The v2 tag being confirmed; null keeps the dialog closed. */
  tag: string | null;
  onClose: () => void;
  /** Throw to keep the dialog open with the error. */
  onConfirm: (tag: string) => unknown;
};

/** The one question before an install crosses from 1.x onto v2. */
export function V2UpdateConfirmDialog({
  tag,
  onClose,
  onConfirm,
}: V2UpdateConfirmDialogProps): JSX.Element {
  return (
    <ConfirmDialog
      open={tag !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Update to ${tag}?`}
      confirmLabel={`Update to ${tag}`}
      tone="primary"
      errorTitle="Couldn’t start the update."
      onConfirm={() => (tag ? onConfirm(tag) : undefined)}
      data-testid="v2-update-confirm"
      confirmTestId="v2-update-confirm-button"
      cancelTestId="v2-update-cancel-button"
    >
      <V2UpdateFacts />
    </ConfirmDialog>
  );
}
