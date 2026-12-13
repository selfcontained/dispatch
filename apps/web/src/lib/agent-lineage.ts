import { projectIdsForScope } from "./project-scope";

/**
 * The sidebar's lineage-to-card projection.
 *
 * Server-side, `parentAgentId` says which agent launched this one as a child.
 * The sidebar has to turn that tree into a two-level display: top-level cards,
 * each with a flat Sub Agents list. That projection is not a pure reading of
 * the lineage — it degrades deep trees and rescues orphans — so it lives here
 * rather than among the agent-type labels and validators.
 */

/**
 * The sidebar card an agent renders in, or its own id when it owns a card.
 *
 * Every agent with a parent renders as a row in the Sub Agents section of a
 * card — persona children and plain children from launch_agent alike.
 * Agents launched with `child: false` carry no
 * parent and own a card.
 *
 * The walk goes all the way to the root rather than stopping at the direct
 * parent. launch_agent now caps new trees at one level of children,
 * but trees launched before that cap exist, and a sub agent row cannot host
 * rows of its own — so a grandchild resolved to its direct parent would render
 * nowhere at all. Resolving to the root flattens any depth into one list.
 *
 * A parent that is not in `agents` ends the walk. An archive cascades to
 * every child, so a missing parent is normally transient — but a child whose
 * parent is merely absent from this list becomes its own card rather than
 * disappearing along with it.
 */
export function cardIdForAgent(
  agent: { id: string; parentAgentId?: string | null },
  agentsById: Map<string, { id: string; parentAgentId?: string | null }>
): string {
  let current = agent;
  // Ordered, so a cycle can be sliced out of the walk rather than merely
  // detected. Bounded by the set size, so a corrupted parent link cannot spin
  // forever.
  const walked = [current.id];
  const seen = new Set<string>(walked);
  while (current.parentAgentId) {
    const parent = agentsById.get(current.parentAgentId);
    if (!parent) break;
    if (seen.has(parent.id)) {
      // A parent cycle has no root to walk to, and simply stopping here would
      // give each member a different answer — every one would resolve to some
      // other member, so none would own a card and the whole cycle would
      // vanish from the sidebar. Electing the lowest id among the cycle's own
      // members makes every member agree on one representative, which then
      // renders the rest as its sub agents. Agents that merely walk *into* a
      // cycle elect the same representative, since the slice excludes the
      // approach path.
      const cycle = walked.slice(walked.indexOf(parent.id));
      return cycle.reduce((lowest, id) => (id < lowest ? id : lowest));
    }
    walked.push(parent.id);
    seen.add(parent.id);
    current = parent;
  }
  return current.id;
}

/** Split an agent list into sidebar cards and the sub agent rows inside them. */
export function partitionAgentsByLineage<
  T extends { id: string; parentAgentId?: string | null },
>(agents: T[]): { topLevel: T[]; subAgentsByCardId: Map<string, T[]> } {
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const topLevel: T[] = [];
  const subAgentsByCardId = new Map<string, T[]>();
  for (const agent of agents) {
    const cardId = cardIdForAgent(agent, agentsById);
    if (cardId === agent.id) {
      topLevel.push(agent);
      continue;
    }
    const siblings = subAgentsByCardId.get(cardId);
    if (siblings) siblings.push(agent);
    else subAgentsByCardId.set(cardId, [agent]);
  }
  return { topLevel, subAgentsByCardId };
}

const lineageByAgents = new WeakMap<
  readonly object[],
  ReturnType<typeof partitionAgentsByLineage>
>();

/** Reuse one lineage projection across the sidebar and task surfaces for an agent-list snapshot. */
export function cachedAgentLineage<
  T extends { id: string; parentAgentId?: string | null },
>(
  agents: readonly T[]
): { topLevel: T[]; subAgentsByCardId: Map<string, T[]> } {
  const cached = lineageByAgents.get(agents) as
    | ReturnType<typeof partitionAgentsByLineage<T>>
    | undefined;
  if (cached) return cached;
  const partition = partitionAgentsByLineage([...agents]);
  lineageByAgents.set(agents, partition);
  return partition;
}

/**
 * Everything that would be archived with `rootId`, to any depth. Mirrors the
 * server cascade: `parentAgentId` only, so a `child: false` agent is left out.
 */
export function descendantAgents<
  T extends { id: string; parentAgentId?: string | null },
>(rootId: string, agents: T[]): T[] {
  const childrenByParent = new Map<string, T[]>();
  for (const agent of agents) {
    const parentId = agent.parentAgentId;
    if (!parentId) continue;
    const siblings = childrenByParent.get(parentId);
    if (siblings) siblings.push(agent);
    else childrenByParent.set(parentId, [agent]);
  }

  const collected: T[] = [];
  // `seen` terminates the walk if a corrupted parent link forms a cycle.
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const currentId = queue.shift() as string;
    for (const child of childrenByParent.get(currentId) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      collected.push(child);
      queue.push(child.id);
    }
  }
  return collected;
}

/**
 * How another agent stands to this one in the lineage: it was launched by
 * this agent (`child`), it launched this agent (`parent`), the same agent
 * launched both (`sibling`), or none of those (`agent`) — which is also the
 * answer when either side is not in `agentsById` (archived, or in another
 * repository), since the lineage cannot be read.
 */
export type AgentRelation = "child" | "parent" | "sibling" | "agent";

export const AGENT_RELATION_LABEL: Record<AgentRelation, string> = {
  child: "child agent",
  parent: "parent",
  sibling: "sibling",
  agent: "agent",
};

export function agentRelation(
  selfId: string,
  otherId: string,
  agentsById: ReadonlyMap<string, { id: string; parentAgentId?: string | null }>
): AgentRelation {
  if (selfId === otherId) return "agent";
  const self = agentsById.get(selfId);
  const other = agentsById.get(otherId);
  if (!self || !other) return "agent";
  if (other.parentAgentId === selfId) return "child";
  if (self.parentAgentId === otherId) return "parent";
  if (self.parentAgentId && self.parentAgentId === other.parentAgentId) {
    return "sibling";
  }
  return "agent";
}

type ScopedAgent = {
  id: string;
  parentAgentId?: string | null;
  projectId?: string | null;
};

const projectScopeByAgents = new WeakMap<
  readonly object[],
  Map<string, string | null>
>();

/**
 * The project each agent is listed under: its sidebar card's. A child renders
 * inside its parent's card, so it is scoped by the card root's project rather
 * than its own row — an older child whose row was left in another project
 * when its parent moved still shows (and stays selectable) with its parent.
 */
export function projectScopeByAgentId(
  agents: readonly ScopedAgent[]
): Map<string, string | null> {
  const cached = projectScopeByAgents.get(agents);
  if (cached) return cached;
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const scope = new Map<string, string | null>();
  for (const agent of agents) {
    const card = agentsById.get(cardIdForAgent(agent, agentsById)) ?? agent;
    scope.set(agent.id, card.projectId ?? null);
  }
  projectScopeByAgents.set(agents, scope);
  return scope;
}

/** The project `agent` is listed under, given the live list it belongs to. */
export function agentScopeProjectId(
  agent: ScopedAgent,
  agents: readonly ScopedAgent[]
): string | null {
  const scope = projectScopeByAgentId(agents);
  return scope.has(agent.id)
    ? (scope.get(agent.id) ?? null)
    : (agent.projectId ?? null);
}

/** Keep whole cards in the selected projects, or every card for All. */
export function agentsInProjectScope<T extends ScopedAgent>(
  agents: readonly T[],
  scopeKey: string | null
): T[] {
  if (!scopeKey) return [...agents];
  const scope = projectScopeByAgentId(agents);
  const ids = projectIdsForScope(scopeKey);
  return agents.filter((agent) => ids.has(scope.get(agent.id) ?? ""));
}
