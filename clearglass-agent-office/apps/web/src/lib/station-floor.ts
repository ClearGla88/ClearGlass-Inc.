// The station floor: the layout an operator draws decides which station gear each agent may use
// (packages/agent_core/station_floor.py, docs/STATION_FLOOR.md). This file only decides what the console may show.
// Truth rule: an agent is drawn away from its desk only while a fresh API snapshot shows it running an action
// that needs a station. Sample or stale data shows desks only. No idle motion, no invented progress.
// Kept free of runtime imports so node:test can load it without the Next.js bundler.
import type { Agent, Mission } from "./types";

export type PropKind = "cabinet" | "core" | "dish" | "studio" | "workbench" | "desk";

export interface FloorRect { id: string; x: number; y: number; w: number; h: number; surface: string }
export interface FloorRoom extends FloorRect { name: string }
export interface FloorProp { id: string; kind: PropKind; x: number; y: number; room?: string; agent: string | null }
export interface FloorBay { id: string; x: number; y: number; room?: string; pc: boolean }
export interface FloorPlan {
  version: 1;
  grid: { w: number; h: number };
  rooms: FloorRoom[];
  hallways: FloorRect[];
  props: FloorProp[];
  bays: FloorBay[];
}

export interface FloorCompute {
  bays: number; with_pc: number; capacity: number; status: string; parallel_runs: false; note: string;
}

export interface FloorLimits { grid_min: number; grid_max: number; rooms: number; hallways: number; props: number; bays: number }

export interface StationFloor {
  enabled: boolean;
  mode: "disabled" | "floor" | "operator_grants";
  plan: FloorPlan | null;
  digest: string | null;
  catalog: Record<string, string | null>;
  surfaces: string[];
  limits: FloorLimits;
  compute: FloorCompute | null;
  bays: { id: string; room: string; pc: boolean; status: string }[];
  agents: { id: string; desk: string | null; room: string | null; draws_on: string[] }[];
}

export const NO_COMPUTE = "NO COMPUTE \u2014 ADD A PC";
export const PROP_KINDS: PropKind[] = ["desk", "cabinet", "core", "dish", "studio", "workbench"];
export const PROP_STATION: Record<PropKind, string | null> = {
  cabinet: "intel_cab", core: "core", dish: "dish", studio: "studio", workbench: "workbench", desk: null,
};
export const PROP_LABEL: Record<PropKind, string> = {
  desk: "Desk: home seat, no capability", cabinet: "Cabinet: files", core: "Memory core: memory", dish: "Signal dish: web",
  studio: "Studio rig: images", workbench: "Workbench: terminal",
};
export const PROP_GLYPH: Record<PropKind, string> = {
  desk: "D", cabinet: "F", core: "M", dish: "W", studio: "I", workbench: "T",
};

export function emptyPlan(w = 24, h = 14): FloorPlan {
  return { version: 1, grid: { w, h }, rooms: [], hallways: [], props: [], bays: [] };
}

/** The room whose rectangle holds this cell, if any. Rooms never overlap. */
export function roomAt(plan: FloorPlan, x: number, y: number): FloorRoom | undefined {
  return plan.rooms.find((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
}

export function homeDesk(plan: FloorPlan, agentId: string): FloorProp | undefined {
  return plan.props.find((p) => p.kind === "desk" && p.agent === agentId);
}

/** Props that supply a station to an agent: in its desk's room, or anywhere when it has no desk. */
export function supplying(plan: FloorPlan, agentId: string, station: string): FloorProp[] {
  const desk = homeDesk(plan, agentId);
  const room = desk ? roomAt(plan, desk.x, desk.y)?.id : undefined;
  return plan.props.filter((p) => PROP_STATION[p.kind] === station
    && (room === undefined || roomAt(plan, p.x, p.y)?.id === room));
}

export interface Placement {
  agentId: string;
  x: number;
  y: number;
  /** "workstation" only while a live run uses that station's prop. */
  at: "desk" | "workstation";
  /** True only when a fresh API snapshot shows the agent working on a task right now. */
  working: boolean;
  station: string | null;
  taskTitle: string | null;
}

type AgentLike = Pick<Agent, "id" | "status" | "current_task_id">;
type MissionLike = { tasks: Pick<Mission["tasks"][number], "id" | "title" | "action">[] };

/**
 * Where each seated agent is drawn. Without live evidence every agent sits at its desk and nothing claims work.
 * With it, an agent whose current task needs a station walks to the nearest prop of that station in its scope.
 */
export function placements(
  plan: FloorPlan, agents: AgentLike[], missions: MissionLike[], actionStations: Record<string, string>, live: boolean,
): Placement[] {
  const tasks = new Map(missions.flatMap((m) => m.tasks).map((t) => [t.id, t]));
  const out: Placement[] = [];
  for (const agent of agents) {
    const desk = homeDesk(plan, agent.id);
    if (!desk) continue; // no desk: no seat on the floor (it draws on the whole station)
    const seat: Placement = { agentId: agent.id, x: desk.x, y: desk.y, at: "desk", working: false, station: null, taskTitle: null };
    const task = agent.current_task_id ? tasks.get(agent.current_task_id) : undefined;
    if (!live || agent.status !== "working" || !task) {
      out.push(seat);
      continue;
    }
    const station = actionStations[task.action.type] ?? null;
    const near = station ? nearest(supplying(plan, agent.id, station), desk) : undefined;
    out.push(near
      ? { ...seat, x: near.x, y: near.y, at: "workstation", working: true, station, taskTitle: task.title }
      : { ...seat, working: true, station, taskTitle: task.title });
  }
  return out;
}

function nearest(props: FloorProp[], from: { x: number; y: number }): FloorProp | undefined {
  const cost = (p: FloorProp) => Math.abs(p.x - from.x) + Math.abs(p.y - from.y);
  return [...props].sort((a, b) => cost(a) - cost(b) || a.id.localeCompare(b.id))[0];
}

/** Compute as the floor states it. With no PC in any bay nothing runs, and the console says so. */
export function computeLine(plan: FloorPlan): { ready: boolean; text: string } {
  const pcs = plan.bays.filter((b) => b.pc).length;
  if (pcs === 0) return { ready: false, text: NO_COMPUTE };
  return { ready: true, text: `${pcs} of ${plan.bays.length} bay${plan.bays.length === 1 ? "" : "s"} with a PC` };
}

/** What the floor may say about runs: an absence is a claim too, so stale or sample data says neither. */
export function runLine(fresh: boolean, working: number): string {
  if (!fresh) return "No live evidence, so run state is not shown.";
  if (working === 0) return "No live run on the floor.";
  return `${working} live run${working === 1 ? "" : "s"} on the floor.`;
}

/** A room id from a typed name: lowercase words joined by hyphens, made unique against existing ids. */
export function slug(name: string, taken: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "item";
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

/** Every id in the plan; ids are unique across rooms, hallways, props and bays. */
export function ids(plan: FloorPlan): Set<string> {
  return new Set([...plan.rooms, ...plan.hallways, ...plan.props, ...plan.bays].map((o) => o.id));
}

export function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** The object on a cell, if any (props and bays share the one-thing-per-cell rule). */
export function occupant(plan: FloorPlan, x: number, y: number): FloorProp | FloorBay | undefined {
  return plan.props.find((p) => p.x === x && p.y === y) ?? plan.bays.find((b) => b.x === x && b.y === y);
}

/** The body the API accepts: derived room fields are dropped, so the server derives them again. */
export function toRequest(plan: FloorPlan) {
  return {
    version: 1,
    grid: plan.grid,
    rooms: plan.rooms.map(({ id, name, x, y, w, h, surface }) => ({ id, name, x, y, w, h, surface })),
    hallways: plan.hallways.map(({ id, x, y, w, h, surface }) => ({ id, x, y, w, h, surface })),
    props: plan.props.map(({ id, kind, x, y, agent }) => ({ id, kind, x, y, agent })),
    bays: plan.bays.map(({ id, x, y, pc }) => ({ id, x, y, pc })),
  };
}
