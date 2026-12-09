import { useState, type ReactNode } from "react";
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

type Addresses = {
  preferred: string;
  addresses: { address: string; interface?: string }[];
};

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

const OTHER = "__other";

function Row({ children }: { children: ReactNode }) {
  return (
    <div
      className="flex h-9 items-center gap-2 pointer-coarse:h-11"
      data-testid="runner-address"
    >
      <span className="shrink-0 text-body-sm text-muted-foreground">
        Address
      </span>
      {children}
    </div>
  );
}

export function RunnerAddressSelect({
  address,
  listed,
  pending,
  choose,
}: ReturnType<typeof useRunnerAddress>) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  if (!address)
    return pending ? (
      <Row>
        <div className="h-full min-w-0 flex-1" />
      </Row>
    ) : null;
  const close = () => {
    setDraft(null);
    setInvalid(false);
  };
  if (draft !== null)
    return (
      <Row>
        <form
          className="flex min-w-0 flex-1 items-center gap-1"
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
            placeholder="Hostname or IP"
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
      </Row>
    );
  const options = listed.some((entry) => entry.address === address)
    ? listed
    : [...listed, { address, interface: undefined }];
  return (
    <Row>
      <Select
        value={address}
        onValueChange={(value) =>
          value === OTHER
            ? setDraft("")
            : choose({
                address: value,
                custom: !listed.some((entry) => entry.address === value),
              })
        }
      >
        <SelectTrigger aria-label="Address" className="min-w-0 flex-1">
          <SelectValue>{address}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((entry) => (
            <SelectItem key={entry.address} value={entry.address}>
              {entry.address}
              {entry.interface && (
                <span className="ml-2 text-muted-foreground">
                  {entry.interface}
                </span>
              )}
            </SelectItem>
          ))}
          <SelectItem value={OTHER}>Other…</SelectItem>
        </SelectContent>
      </Select>
    </Row>
  );
}
