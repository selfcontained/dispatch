import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useAtomValue } from "jotai";
import type { Block } from "@dispatch/shared";
import type { Agent } from "@/components/app/types";
import { useComposerTurn } from "@/hooks/use-composer-turn";
import { useDrawerRoute } from "@/hooks/use-drawer-route";
import { chatShowProgressTextAtom } from "@/lib/store";
import { turnTrace } from "./trace";

type ActivityAgent = Pick<Agent, "id" | "currentTurn">;
type Location = NonNullable<Agent["currentTurn"]>;
export type Panel = "tools" | "text";
type Session = {
  agentId: string;
  location: Location;
  panel: Panel | null;
  target: string | null;
  drawer: string | null;
  dismissed?: boolean;
  positions: Record<Panel, number | null>;
};

function useActivity(agent: ActivityAgent | null) {
  const { threadId, findingId } = useDrawerRoute();
  const here = findingId ?? threadId;
  const [session, setSession] = useState<Session | null>(null);
  const current = agent?.currentTurn;
  // Home and the drawer show the same turn. Only the reader moves between
  // them. Keep its place, even if the drawer unmounts while reading.
  if (
    agent &&
    current &&
    (session?.agentId !== agent.id ||
      session.location.blockId !== current.blockId)
  ) {
    setSession({
      agentId: agent.id,
      location: current,
      panel: null,
      target: here,
      drawer: here,
      positions: { text: null, tools: null },
    });
  } else if (session && session.agentId !== agent?.id) {
    setSession(null);
  } else if (session && session.drawer !== here) {
    setSession({ ...session, drawer: here, target: here });
  }
  const block = useComposerTurn(
    session?.agentId ?? "",
    session?.location.blockId ?? "",
    !!current
  );
  const trace = useMemo(() => block && turnTrace(block.turn), [block]);
  const location = session?.location;
  const atSource =
    location?.threadId === here &&
    (location.streamId ?? agent?.id) === agent?.id;
  const finished = !!block?.turn.settled;
  const quiet =
    block?.kind === "text" &&
    !!block.data?.backgroundTurn &&
    !block.turn.error &&
    !block.turn.interrupted;
  const dismiss =
    session?.dismissed || (finished && !session?.panel && (atSource || quiet));
  useEffect(() => {
    if (dismiss && !current) setSession(null);
  }, [dismiss, current]);
  if (!session || !block || !trace || dismiss) return null;
  return {
    ...session,
    block,
    trace,
    change: (panel: Panel | null, target: string | null) =>
      setSession({ ...session, panel, target }),
    dismiss: () => setSession({ ...session, dismissed: true }),
  };
}

const Activity = createContext<ReturnType<typeof useActivity>>(null);
// A stable id keeps feed rows independent of streamed text and step updates.
const LiveId = createContext<string | null>(null);

export function ComposerActivityProvider({
  agent,
  children,
}: {
  agent: ActivityAgent | null;
  children: ReactNode;
}) {
  const activity = useActivity(agent);
  return (
    <Activity.Provider value={activity}>
      <LiveId.Provider
        value={
          activity && !activity.block.turn.settled ? activity.block.id : null
        }
      >
        {children}
      </LiveId.Provider>
    </Activity.Provider>
  );
}

export function useActivityForAgent(agentId: string | null) {
  const activity = useContext(Activity);
  return activity?.agentId === agentId ? activity : null;
}

export function useLiveComposerId() {
  return useContext(LiveId);
}

export function usePlaceholderId() {
  const id = useLiveComposerId();
  const showProgress = useAtomValue(chatShowProgressTextAtom);
  return showProgress ? null : id;
}

// Never hide a handoff, a discussion anchor, or a settled answer.
export function isComposerPlaceholder(block: Block, id: string | null) {
  return (
    block.id === id &&
    block.turn &&
    !block.turn.settled &&
    block.kind === "text" &&
    !block.attachments.length &&
    !block.blocks?.length &&
    !block.replyCount &&
    !block.reactions?.length &&
    !block.turn.questions?.length
  );
}
