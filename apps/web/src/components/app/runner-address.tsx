import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAtom } from "jotai";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api } from "@/lib/api";
import { atomWithLocalStorage } from "@/lib/store";
import { useViewportWidth } from "@/hooks/use-viewport-width";

type Choice = { address: string; custom: boolean };

const runnerAddressAtom = atomWithLocalStorage<Choice | null>(
  "dispatch:runnerAddress",
  null,
  {
    validate: (value): value is Choice | null =>
      value === null ||
      (typeof value === "object" &&
        typeof (value as Choice).address === "string" &&
        typeof (value as Choice).custom === "boolean"),
  }
);

type Address = { address: string; interface?: string; virtual?: boolean };

type Addresses = { preferred: string; addresses: Address[] };

/** The address runner commands name: the last choice, else Dispatch's own. */
export function useRunnerAddress() {
  const [saved, choose] = useAtom(runnerAddressAtom);
  const query = useQuery({
    queryKey: ["runner-addresses"],
    queryFn: () => api<Addresses>("/api/v1/runners/addresses"),
    retry: false,
  });
  const listed = query.data?.addresses ?? [];
  // A listed address that has since gone away is dropped; a typed one stays.
  const usable =
    saved &&
    (saved.custom || listed.some((entry) => entry.address === saved.address));
  return {
    address: usable ? saved.address : query.data?.preferred,
    preferred: query.data?.preferred,
    listed,
    pending: query.isPending,
    choose,
  };
}

function validAddress(value: string) {
  return (
    /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(value) ||
    /^\[?[0-9a-f]*:[0-9a-f:]+\]?$/i.test(value)
  );
}

/** True for the typed-address field, whose Escape must not close the dialog. */
export function inAddressEditor(target: EventTarget | null) {
  return target instanceof Element && !!target.closest("[data-address-editor]");
}

const OTHER = "__other";
const SHOW_ALL = "__all";
const LABEL = "Runner connects to";

function Field({ children }: { children?: ReactNode }) {
  return (
    <div className="space-y-1" data-testid="runner-address">
      <span className="block text-body-md">{LABEL}</span>
      <div className="flex h-9 items-center pointer-coarse:h-11">
        {children}
      </div>
      <p className="text-body-sm text-muted-foreground">
        The runner uses this to reach Dispatch.
      </p>
    </div>
  );
}

function AddressName({ entry }: { entry: Address }) {
  return (
    <>
      {entry.address}
      {entry.interface && (
        <span className="text-muted-foreground"> · {entry.interface}</span>
      )}
    </>
  );
}

/** The choice made on an earlier step, with the way back to change it. */
export function RunnerAddressSummary({
  address,
  onChange,
}: {
  address: string;
  onChange: () => void;
}) {
  return (
    <div className="min-w-0 text-body-sm" data-testid="runner-address-summary">
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">{LABEL}</span>
        <Button
          type="button"
          variant="link"
          size="inline"
          className="shrink-0"
          aria-label="Change address"
          onClick={onChange}
        >
          Change
        </Button>
      </div>
      {/* One line whatever the length: the command below shows it in full. */}
      <p className="truncate" title={address}>
        {address}
      </p>
    </div>
  );
}

export function RunnerAddressSelect({
  address,
  preferred,
  listed,
  pending,
  choose,
}: ReturnType<typeof useRunnerAddress>) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // The full placeholder would be cut off below the `sm` breakpoint.
  const narrow = useViewportWidth(1024) < 640;
  // "Show all" is an item, and picking one closes the list unless told not to.
  const keepOpen = useRef(false);
  // Leaving the typed field unmounts it: give focus back to the selector.
  const trigger = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (draft !== null || !refocus.current) return;
    refocus.current = false;
    trigger.current?.focus();
  }, [draft]);
  if (!address) return pending ? <Field /> : null;
  const close = () => {
    refocus.current = true;
    setDraft(null);
    setInvalid(false);
  };
  if (draft !== null)
    return (
      <Field>
        <form
          className="flex min-w-0 flex-1 items-center gap-1"
          data-address-editor
          onKeyDown={(event) => {
            if (event.key === "Escape") close();
          }}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            const value = draft
              .trim()
              .replace(/^\[|\]$/g, "")
              .toLowerCase();
            if (!validAddress(value)) return setInvalid(true);
            choose({
              address: value,
              custom: !listed.some((entry) => entry.address === value),
            });
            close();
          }}
        >
          <Input
            autoFocus
            aria-label="Hostname or IP address"
            aria-invalid={invalid}
            placeholder={
              narrow ? "Hostname or IP" : "Hostname or IP this runner can reach"
            }
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1"
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setInvalid(false);
            }}
          />
          <Button type="submit" disabled={!draft.trim()}>
            Use
          </Button>
          <IconButton label="Cancel" onClick={close}>
            <X aria-hidden="true" />
          </IconButton>
        </form>
      </Field>
    );
  const entries: Address[] = listed.some((entry) => entry.address === address)
    ? listed
    : [...listed, { address }];
  const main = entries.filter(
    (entry) =>
      !entry.virtual || entry.address === address || entry.address === preferred
  );
  const hidden = entries.filter((entry) => !main.includes(entry));
  const item = (entry: Address) => (
    <SelectItem key={entry.address} value={entry.address}>
      <AddressName entry={entry} />
    </SelectItem>
  );
  return (
    <Field>
      <Select
        value={address}
        open={open}
        onOpenChange={(next) => {
          if (!next && keepOpen.current) {
            keepOpen.current = false;
            return;
          }
          setOpen(next);
          if (!next) setShowAll(false);
        }}
        onValueChange={(value) => {
          // Type-ahead on the closed selector picks items too; these two are
          // actions, taken only from the open list.
          if (!open && (value === SHOW_ALL || value === OTHER)) return;
          if (value === SHOW_ALL) {
            keepOpen.current = true;
            setShowAll(true);
          } else if (value === OTHER) setDraft("");
          else
            choose({
              address: value,
              custom: !listed.some((entry) => entry.address === value),
            });
        }}
      >
        <SelectTrigger
          ref={trigger}
          aria-label={LABEL}
          // A hostname fills the row before its ellipsis, hyphens or not.
          className="min-w-0 flex-1 [&>span]:break-all"
        >
          <SelectValue>
            <AddressName
              entry={entries.find((entry) => entry.address === address)!}
            />
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {main.map(item)}
          <SelectItem value={OTHER}>Other…</SelectItem>
          {hidden.length > 0 &&
            (showAll ? (
              hidden.map(item)
            ) : (
              <SelectItem value={SHOW_ALL}>Show all</SelectItem>
            ))}
        </SelectContent>
      </Select>
    </Field>
  );
}
