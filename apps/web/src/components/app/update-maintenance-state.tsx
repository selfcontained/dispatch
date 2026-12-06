import { Spinner } from "@/components/ui/spinner";

export function UpdateMaintenanceState(): JSX.Element {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background text-muted-foreground">
      <div role="status" className="flex items-center gap-2 text-body-md">
        <Spinner />
        Dispatch is updating
      </div>
    </div>
  );
}
