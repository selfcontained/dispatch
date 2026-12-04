import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { v2UpdateWarning } from "./release-utils";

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
      description={v2UpdateWarning}
      confirmLabel={`Update to ${tag}`}
      tone="primary"
      errorTitle="Couldn’t start the update."
      onConfirm={() => (tag ? onConfirm(tag) : undefined)}
      data-testid="v2-update-confirm"
      confirmTestId="v2-update-confirm-button"
      cancelTestId="v2-update-cancel-button"
    />
  );
}
