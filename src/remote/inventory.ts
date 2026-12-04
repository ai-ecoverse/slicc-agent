import {
  type AgentsSummary,
  INVENTORY_STATUSES,
  type InventorySnapshot,
  type InventoryState,
  type InventoryStatus,
} from '../services.ts';

export function narrowInventory(state: InventoryState, cone: string | null): InventorySnapshot {
  const known = (id: string | null) =>
    id !== null && state.agents.some((row) => row.kind === 'cone' && row.id === id);
  const home = known(cone) ? cone : state.active;
  const agents = state.agents
    .filter((row) => row.cone === home)
    .map(({ cone: _, ...agent }) => agent);
  const counts = Object.fromEntries(INVENTORY_STATUSES.map((status) => [status, 0])) as Record<
    InventoryStatus,
    number
  >;
  for (const agent of agents) counts[agent.status] += 1;
  return { seq: state.seq, changedAt: state.changedAt, counts, agents };
}

export interface RemoteCone {
  id: string;
  name: string;
  status: InventoryStatus;
  queued: number;
}

export interface RemoteCones {
  shown: string;
  cones: RemoteCone[];
}

export function conesOf(state: InventoryState, summary: AgentsSummary): RemoteCones {
  const names = new Map(
    summary.agents.flatMap((agent) => (agent.kind === 'cone' ? [[agent.id, agent.name]] : []))
  );
  const cones = state.agents.flatMap((row) => {
    const name = names.get(row.id);
    if (row.kind !== 'cone' || name === undefined) return [];
    return [{ id: row.id, name, status: row.status, queued: row.queued }];
  });
  return { shown: state.active, cones };
}
