import { useEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { useParams } from "react-router-dom";
import { isPreviewId, previewOpenUrl } from "@dispatch/shared";
import { Alert } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import { api } from "@/lib/api";
import { navigateDocument } from "@/lib/navigate-document";

/**
 * Passwordless dev stacks only: `/api/v1/previews/:id/open` sends a browser
 * without the dev preview cookie here. Mint it with an origin-checked POST,
 * then go back to the open route.
 */
export function PreviewOpenRoute() {
  const { previewId } = useParams();
  const valid = isPreviewId(previewId);
  const started = useRef(false);
  const session = useMutation({
    mutationFn: async () => {
      const result = await api<{ ok?: boolean }>(
        "/api/v1/previews/dev-session",
        { method: "POST" }
      );
      if (result?.ok !== true) throw new Error("No preview session.");
    },
    onSuccess: () => navigateDocument(previewOpenUrl(previewId!)),
  });
  const { mutate } = session;

  useEffect(() => {
    if (!valid || started.current) return;
    started.current = true;
    mutate();
  }, [valid, mutate]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-4 text-muted-foreground">
      {!valid ? (
        <Alert
          title="Invalid preview link."
          className="w-full max-w-sm"
          action={{
            label: "Go to Dispatch",
            onClick: () => navigateDocument("/"),
          }}
        />
      ) : session.isError ? (
        <Alert
          title="Couldn’t open preview."
          error={session.error}
          className="w-full max-w-sm"
          action={{
            label: "Retry",
            onClick: () => mutate(),
            pending: session.isPending,
          }}
        />
      ) : (
        <div role="status" className="flex items-center gap-2 text-body-md">
          <Spinner />
          Opening preview…
        </div>
      )}
    </main>
  );
}
