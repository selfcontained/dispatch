import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { useAuthContext } from "@/contexts/auth-context";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { SetPasswordForm } from "./set-password-form";

export function ExposureBanner() {
  const { exposed } = useAuthContext();
  const [open, setOpen] = useState(false);
  if (!exposed) return null;

  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-2 border-b border-warning/line bg-warning/tint px-3 pb-2 pt-[calc(0.5rem+var(--safe-area-top))] text-body-md text-warning-ink"
    >
      <ShieldAlert className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">
        Anyone on your network can control Dispatch. Set a password.
      </span>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button size="sm" className="shrink-0">
            Set password
          </Button>
        </DialogTrigger>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>Set a Dispatch password</DialogTitle>
            <DialogDescription>
              Require a password to control Dispatch from your network.
            </DialogDescription>
          </DialogHeader>
          <SetPasswordForm inDialog onSuccess={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}
