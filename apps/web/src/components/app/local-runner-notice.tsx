import { Alert } from "@/components/ui/alert";
import { useHealth } from "@/hooks/use-health";

export function LocalRunnerNotice() {
  const { localRunner } = useHealth(true);
  if (!localRunner || localRunner.state === "ready") return null;
  return (
    <Alert
      tone="warning"
      title={
        localRunner.state === "starting"
          ? "Local runner starting"
          : "Local runner unavailable"
      }
      className="m-2"
    >
      {localRunner.state === "failed"
        ? localRunner.reason
        : "Local agents are unavailable"}
    </Alert>
  );
}
