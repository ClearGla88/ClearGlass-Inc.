"use client";

// Station floor: view the saved layout, or open build mode to draw rooms and hallways, set surfaces,
// and place props, bays and desks. Every option is available at once: nothing is unlocked by play.
// What the view may claim follows docs/TRUTH_REMEDIATION.md: agents leave their desks only on fresh evidence.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type PointerEvent } from "react";
import { Button, ErrorLine, post, useAction } from "@/components/actions";
import {
  NO_COMPUTE, PROP_GLYPH, PROP_KINDS, PROP_LABEL, computeLine, emptyPlan, ids, occupant, overlaps,
  placements, roomAt, runLine, slug, toRequest, type FloorLimits, type FloorPlan, type FloorRoom, type PropKind,
  type StationFloor,
} from "@/lib/station-floor";
import type { AgentStatus } from "@/lib/types";

const CELL = 24;
const SURFACE_FILL: Record<string, string> = {
  concrete: "rgba(148, 163, 184, 0.07)", carpet: "rgba(165, 180, 252, 0.13)", tile: "rgba(125, 211, 252, 0.10)",
  wood: "rgba(251, 191, 36, 0.10)", metal: "rgba(148, 163, 184, 0.15)", glass: "rgba(103, 232, 249, 0.08)",
};
const SURFACES = Object.keys(SURFACE_FILL);
type Tool = "room" | "hallway" | "surface" | "prop" | "bay" | "erase";
const TOOLS: [Tool, string][] = [
  ["room", "Room"], ["hallway", "Hallway"], ["surface", "Surface"], ["prop", "Prop"], ["bay", "Bay"], ["erase", "Erase"],
];
const FIELD = "mt-1 block w-full rounded border border-line bg-bg p-2 text-sm";

export interface FloorAgent { id: string; name: string; callsign: string; status: AgentStatus; current_task_id: string | null }
export interface FloorTask { id: string; title: string; action: { type: string; params: Record<string, unknown> } }
export interface FloorEvent { seq: number; ts: string; text: string }

type Cell = { x: number; y: number };
type Box = Cell & { w: number; h: number };
const boxOf = (a: Cell, b: Cell): Box =>
  ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x) + 1, h: Math.abs(a.y - b.y) + 1 });
const inside = (o: Cell, r: Box) => o.x >= r.x && o.x < r.x + r.w && o.y >= r.y && o.y < r.y + r.h;

export function StationFloorView({ floor, live, fresh, agents, missions, actionMap, recent }: {
  floor: StationFloor | null; live: boolean; fresh: boolean; agents: FloorAgent[];
  missions: { tasks: FloorTask[] }[]; actionMap: Record<string, string>; recent: FloorEvent[];
}) {
  const router = useRouter();
  const saved = floor?.plan ?? null;
  const limits: FloorLimits = floor?.limits ?? { rooms: 24, hallways: 48, props: 200, bays: 32, grid_min: 4, grid_max: 64 };
  const [mode, setMode] = useState<"view" | "build">("view");
  const [draft, setDraft] = useState<FloorPlan>(() => structuredClone(saved ?? emptyPlan()));
  const [tool, setTool] = useState<Tool>("room");
  const [kind, setKind] = useState<PropKind>("desk");
  const [surface, setSurface] = useState("concrete");
  const [roomName, setRoomName] = useState("");
  const [deskAgent, setDeskAgent] = useState("");
  const [bayPc, setBayPc] = useState(true);
  const [at, setAt] = useState<Box>({ x: 0, y: 0, w: 4, h: 3 });
  const [drag, setDrag] = useState<{ start: Cell; end: Cell } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const { pending, error, run } = useAction();

  // A live console refreshes its snapshot while visible; build mode never refreshes under an open draft.
  useEffect(() => {
    if (mode !== "view" || !live) return;
    const refresh = () => { if (document.visibilityState === "visible") router.refresh(); };
    const timer = window.setInterval(refresh, 30_000);
    return () => window.clearInterval(timer);
  }, [mode, live, router]);

  const plan = mode === "build" ? draft : saved;
  const seats = useMemo(() => (saved ? placements(saved, agents, missions, actionMap, fresh) : []),
    [saved, agents, missions, actionMap, fresh]);
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const seatedIds = new Set((plan?.props ?? []).flatMap((p) => (p.agent ? [p.agent] : [])));

  function update(edit: (p: FloorPlan) => string | null): boolean {
    const next = structuredClone(draft);
    const problem = edit(next);
    setNotice(problem);
    if (!problem) setDraft(next);
    return !problem;
  }

  function addBox(box: Box) {
    if (tool === "room") {
      const name = roomName.trim();
      const added = update((p) => {
        if (!name) return "Type a room name first.";
        if (box.w < 2 || box.h < 2) return "A room is at least 2 by 2 cells.";
        if (box.x + box.w > p.grid.w || box.y + box.h > p.grid.h) return "The room does not fit inside the grid.";
        if ([...p.rooms, ...p.hallways].some((o) => overlaps(o, box))) return "A room cannot overlap a room or a hallway.";
        if (p.rooms.length >= limits.rooms) return `At most ${limits.rooms} rooms.`;
        p.rooms.push({ id: slug(name, ids(p)), name: name.slice(0, 40), ...box, surface });
        return null;
      });
      if (added) setRoomName("");
      return;
    }
    update((p) => {
      if (box.x + box.w > p.grid.w || box.y + box.h > p.grid.h) return "The hallway does not fit inside the grid.";
      if (p.rooms.some((o) => overlaps(o, box))) return "A hallway cannot run through a room.";
      if (p.hallways.length >= limits.hallways) return `At most ${limits.hallways} hallways.`;
      p.hallways.push({ id: slug("hall", ids(p)), ...box, surface });
      return null;
    });
  }

  function applyCell(c: Cell) {
    update((p) => {
      if (c.x < 0 || c.y < 0 || c.x >= p.grid.w || c.y >= p.grid.h) return "That cell is outside the grid.";
      const room = roomAt(p, c.x, c.y);
      const hall = p.hallways.find((h) => inside(c, h));
      const here = occupant(p, c.x, c.y);
      if (tool === "surface") {
        const target = room ?? hall;
        if (!target) return "Pick a room or hallway to set its surface.";
        target.surface = surface;
        return null;
      }
      if (tool === "erase") {
        if (here) {
          p.props = p.props.filter((o) => o !== here);
          p.bays = p.bays.filter((o) => o !== here);
        } else if (hall) {
          p.hallways = p.hallways.filter((h) => h !== hall);
        } else if (room) {
          removeRoom(p, room);
        } else {
          return "Nothing here to erase.";
        }
        return null;
      }
      if (!room) return "Props and bays go inside a room.";
      if (tool === "bay") {
        const bay = p.bays.find((b) => b.x === c.x && b.y === c.y);
        if (bay) {
          bay.pc = !bay.pc;
          return null;
        }
        if (here) return "That cell is taken.";
        if (p.bays.length >= limits.bays) return `At most ${limits.bays} bays.`;
        p.bays.push({ id: slug("bay", ids(p)), x: c.x, y: c.y, pc: bayPc });
        return null;
      }
      if (tool !== "prop") return "Draw rooms and hallways by dragging, or use Apply.";
      if (here) return "That cell is taken.";
      const agent = kind === "desk" && deskAgent ? deskAgent : null;
      if (agent && p.props.some((o) => o.agent === agent)) return "That agent already has a desk. Reassign it in the list.";
      if (p.props.length >= limits.props) return `At most ${limits.props} props.`;
      p.props.push({ id: slug(kind, ids(p)), kind, x: c.x, y: c.y, agent });
      return null;
    });
  }

  function cellAt(e: PointerEvent<SVGSVGElement>): Cell | null {
    if (!plan) return null;
    const box = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - box.left) / box.width) * plan.grid.w);
    const y = Math.floor(((e.clientY - box.top) / box.height) * plan.grid.h);
    return x >= 0 && y >= 0 && x < plan.grid.w && y < plan.grid.h ? { x, y } : null;
  }

  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    if (mode !== "build") return;
    const c = cellAt(e);
    if (!c) return;
    if (tool === "room" || tool === "hallway") {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDrag({ start: c, end: c });
    } else {
      applyCell(c);
    }
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    if (!drag) return;
    const c = cellAt(e);
    if (c && (c.x !== drag.end.x || c.y !== drag.end.y)) setDrag({ ...drag, end: c });
  };
  const onUp = () => {
    if (!drag) return;
    addBox(boxOf(drag.start, drag.end));
    setDrag(null);
  };

  function resize(w: number, h: number) {
    update((p) => {
      if (![w, h].every((n) => Number.isInteger(n) && n >= limits.grid_min && n <= limits.grid_max)) {
        return `The grid is ${limits.grid_min} to ${limits.grid_max} cells each way.`;
      }
      const all = [...p.rooms, ...p.hallways, ...p.props.map((o) => ({ ...o, w: 1, h: 1 })), ...p.bays.map((o) => ({ ...o, w: 1, h: 1 }))];
      if (all.some((o) => o.x + o.w > w || o.y + o.h > h)) return "Something on the floor sits outside that size.";
      p.grid = { w, h };
      return null;
    });
  }

  const startBuild = () => {
    setDraft(structuredClone(saved ?? emptyPlan()));
    setNotice(null);
    setMode("build");
  };
  const ready = reason.trim().length >= 8 && !pending;
  const compute = plan ? computeLine(plan) : null;
  const summary = plan
    ? `${plan.rooms.length} rooms, ${plan.hallways.length} hallways, ${plan.props.length} props, ${plan.bays.length} bays. ${compute?.text}.`
    : "No floor plan.";

  return (
    <div className="space-y-4">
      <ModeNotice floor={floor} fresh={fresh} />

      <div className="flex flex-wrap items-center gap-2">
        {mode === "view"
          ? <Button gated={false} variant="primary" onClick={startBuild}>Open build mode</Button>
          : <Button gated={false} onClick={() => { setMode("view"); setNotice(null); }}>Leave build mode (discard draft)</Button>}
        {compute && (
          <span role="status" className={`mono text-sm ${compute.ready ? "text-dim" : "text-warn"}`}>
            {compute.ready ? `Compute: ${compute.text}` : compute.text}
          </span>
        )}
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <section className="glass glass-edge space-y-3 p-3 sm:p-4">
          {plan ? (
            <svg
              viewBox={`0 0 ${plan.grid.w * CELL} ${plan.grid.h * CELL}`}
              width="100%"
              role="img"
              aria-label={`Station floor. ${summary}`}
              className={`block select-none rounded-lg border border-line bg-bg ${mode === "build" ? "cursor-crosshair touch-none" : ""}`}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={() => setDrag(null)}
            >
              <defs>
                <pattern id="cg-floor-grid" width={CELL} height={CELL} patternUnits="userSpaceOnUse">
                  <path d={`M ${CELL} 0 L 0 0 0 ${CELL}`} fill="none" stroke="var(--cg-line)" strokeWidth="1" />
                </pattern>
              </defs>
              <rect width="100%" height="100%" fill="url(#cg-floor-grid)" />
              {plan.hallways.map((h) => (
                <rect key={h.id} x={h.x * CELL} y={h.y * CELL} width={h.w * CELL} height={h.h * CELL}
                  fill={SURFACE_FILL[h.surface] ?? SURFACE_FILL.concrete} stroke="var(--cg-line)" strokeDasharray="4 3" />
              ))}
              {plan.rooms.map((r) => (
                <g key={r.id}>
                  <rect x={r.x * CELL} y={r.y * CELL} width={r.w * CELL} height={r.h * CELL} rx={4}
                    fill={SURFACE_FILL[r.surface] ?? SURFACE_FILL.concrete} stroke="var(--cg-accent-2)" strokeOpacity={0.55} />
                  <text x={r.x * CELL + 5} y={r.y * CELL + 12} fontSize={9} fill="var(--cg-ink-dim)">{r.name}</text>
                </g>
              ))}
              {plan.bays.map((b) => (
                <g key={b.id}>
                  <title>{b.pc ? `Bay ${b.id}: PC installed` : `Bay ${b.id}: ${NO_COMPUTE}`}</title>
                  <rect x={b.x * CELL + 2} y={b.y * CELL + 2} width={CELL - 4} height={CELL - 4} rx={3} fill="none"
                    stroke={b.pc ? "var(--cg-accent)" : "var(--cg-warn)"} strokeDasharray={b.pc ? undefined : "3 2"} />
                  <text x={b.x * CELL + CELL / 2} y={b.y * CELL + CELL / 2 + 2} fontSize={b.pc ? 7 : 5.5} textAnchor="middle"
                    fill={b.pc ? "var(--cg-accent)" : "var(--cg-warn)"}>{b.pc ? "PC" : "NO PC"}</text>
                </g>
              ))}
              {plan.props.map((p) => (
                <g key={p.id}>
                  <title>{`${PROP_LABEL[p.kind]}${p.agent ? `, home desk of ${nameOf(p.agent)}` : p.kind === "desk" ? ", unassigned" : ""}`}</title>
                  <rect x={p.x * CELL + 3} y={p.y * CELL + 3} width={CELL - 6} height={CELL - 6} rx={p.kind === "desk" ? 2 : 6}
                    fill="var(--cg-glass-strong)" stroke={p.kind === "desk" ? "var(--cg-ink-faint)" : "var(--cg-accent-2)"} />
                  <text x={p.x * CELL + CELL / 2} y={p.y * CELL + CELL / 2 + 3} fontSize={8} textAnchor="middle"
                    fill="var(--cg-ink)">{PROP_GLYPH[p.kind]}</text>
                </g>
              ))}
              {drag && (() => {
                const b = boxOf(drag.start, drag.end);
                return <rect x={b.x * CELL} y={b.y * CELL} width={b.w * CELL} height={b.h * CELL} fill="none"
                  stroke="var(--cg-accent)" strokeDasharray="5 3" />;
              })()}
              {mode === "view" && seats.map((s) => (
                <g key={s.agentId} className="transition-transform duration-700 ease-out motion-reduce:transition-none"
                  style={{ transform: `translate(${s.x * CELL + CELL - 6}px, ${s.y * CELL + CELL - 6}px)` }}>
                  <title>
                    {s.working
                      ? `${nameOf(s.agentId)}: running "${s.taskTitle}"${s.at === "workstation" ? ` at the ${s.station} station` : " at its desk"} (live)`
                      : `${nameOf(s.agentId)}: at its desk; no live run shown`}
                  </title>
                  <circle r={5} fill={s.working ? "var(--cg-accent)" : "var(--cg-muted)"} stroke="var(--cg-bg)" strokeWidth={1.5} />
                </g>
              ))}
            </svg>
          ) : <p role="status" className="text-sm text-dim">No floor plan saved. Open build mode to draw one.</p>}
          <Legend />
        </section>

        <aside className="space-y-4">
          {mode === "build" && plan ? (
            <section className="glass glass-edge space-y-3 p-4" aria-label="Build tools">
              <fieldset>
                <legend className="label">Tool</legend>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {TOOLS.map(([id, text]) => (
                    <button key={id} type="button" aria-pressed={tool === id} onClick={() => setTool(id)}
                      className={`min-h-9 rounded-lg border px-2.5 text-sm ${tool === id ? "border-accent/50 bg-accent/15 text-accent" : "border-line text-dim hover:text-ink"}`}>
                      {text}
                    </button>
                  ))}
                </div>
              </fieldset>
              {tool === "room" && (
                <label className="block text-sm">Room name
                  <input value={roomName} maxLength={40} onChange={(e) => setRoomName(e.target.value)} className={FIELD} />
                </label>
              )}
              {(tool === "room" || tool === "hallway" || tool === "surface") && (
                <label className="block text-sm">Surface (looks only)
                  <select value={surface} onChange={(e) => setSurface(e.target.value)} className={FIELD}>
                    {SURFACES.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </label>
              )}
              {tool === "prop" && <>
                <label className="block text-sm">Prop
                  <select value={kind} onChange={(e) => setKind(e.target.value as PropKind)} className={FIELD}>
                    {PROP_KINDS.map((k) => <option key={k} value={k}>{PROP_LABEL[k]}</option>)}
                  </select>
                </label>
                {kind === "desk" && (
                  <label className="block text-sm">Seat agent (optional)
                    <select value={deskAgent} onChange={(e) => setDeskAgent(e.target.value)} className={FIELD}>
                      <option value="">Unassigned desk</option>
                      {agents.filter((a) => !seatedIds.has(a.id)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </label>
                )}
              </>}
              {tool === "bay" && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={bayPc} onChange={(e) => setBayPc(e.target.checked)} /> New bays come with a PC
                </label>
              )}
              <p className="text-xs text-faint">
                {tool === "room" || tool === "hallway" ? "Drag across the grid, or enter a position and size."
                  : tool === "bay" ? "Click a cell in a room to add a bay; click a bay to add or remove its PC."
                  : "Click a cell, or enter its position."}
              </p>
              <div className="grid grid-cols-4 gap-2">
                {(["x", "y", "w", "h"] as const).filter((k) => tool === "room" || tool === "hallway" || k === "x" || k === "y").map((k) => (
                  <label key={k} className="text-xs">{k}
                    <input type="number" min={k === "w" || k === "h" ? 1 : 0} value={at[k]}
                      onChange={(e) => setAt({ ...at, [k]: Number(e.target.value) })} className={FIELD} />
                  </label>
                ))}
              </div>
              <Button gated={false} onClick={() => (tool === "room" || tool === "hallway" ? addBox(at) : applyCell(at))}>Apply</Button>
              <div className="grid grid-cols-2 gap-2">
                <label className="text-xs">Grid width
                  <input type="number" min={limits.grid_min} max={limits.grid_max} value={plan.grid.w}
                    onChange={(e) => resize(Number(e.target.value), plan.grid.h)} className={FIELD} />
                </label>
                <label className="text-xs">Grid height
                  <input type="number" min={limits.grid_min} max={limits.grid_max} value={plan.grid.h}
                    onChange={(e) => resize(plan.grid.w, Number(e.target.value))} className={FIELD} />
                </label>
              </div>
              {notice && <p role="alert" className="text-sm text-warn">{notice}</p>}
              <DraftList plan={draft} agents={agents} onChange={setDraft} />
              <label className="block text-sm">Owner reason (8+ characters, recorded in the audit ledger)
                <input value={reason} onChange={(e) => setReason(e.target.value)} className={FIELD} />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" disabled={!ready}
                  onClick={() => run(() => post("stations/floor", { plan: toRequest(draft), reason }), () => setMode("view"))}>
                  {pending ? "Saving…" : "Save floor"}
                </Button>
                {saved && (
                  <Button variant="danger" disabled={!ready}
                    onClick={() => {
                      if (!window.confirm("Clear the floor plan? Per-agent operator grants decide station access again.")) return;
                      run(() => post("stations/floor/clear", { reason }), () => setMode("view"));
                    }}>
                    Clear floor plan
                  </Button>
                )}
              </div>
              <ErrorLine error={error} />
              <p className="text-xs text-faint">
                Saving changes the permission surface on the next action. A prop never grants a tool, powers a station or
                skips an approval. Agents without a desk draw on every room&apos;s gear.
              </p>
            </section>
          ) : (
            <ScopePanel floor={floor} agents={agents} seats={seats} fresh={fresh} />
          )}
          <section className="glass glass-edge space-y-2 p-4">
            <p className="label">Recorded station activity (audit ledger)</p>
            {recent.length === 0
              ? <p className="text-sm text-dim">No station events in this snapshot.</p>
              : <ol className="space-y-1.5">
                  {recent.map((e) => (
                    <li key={e.seq} className="text-xs"><span className="mono text-faint">{e.ts.slice(11, 19)}</span> {e.text}</li>
                  ))}
                </ol>}
            <p className="text-xs text-faint">Recorded events, not live motion. <Link href="/audit" className="text-accent">Audit Ledger</Link></p>
          </section>
        </aside>
      </div>
    </div>
  );
}

function removeRoom(p: FloorPlan, room: FloorRoom) {
  p.rooms = p.rooms.filter((r) => r !== room);
  p.props = p.props.filter((o) => !inside(o, room));
  p.bays = p.bays.filter((o) => !inside(o, room));
}

function ModeNotice({ floor, fresh }: { floor: StationFloor | null; fresh: boolean }) {
  const text = !floor
    ? "This snapshot has no station floor data. You can draft a floor; saving needs a running Agent Office API."
    : floor.mode === "disabled"
      ? "The station pilot is off (OFFICE_STATIONS_PILOT), so a saved floor gates nothing until it is switched on."
      : floor.mode === "operator_grants"
        ? "No floor plan is saved: per-agent operator grants decide station access. Saving a floor makes the layout the permission surface."
        : fresh
          ? "Live: an agent away from its desk is running that station's action now. An agent at its desk in accent colour is running an action that needs no station."
          : "No live evidence: agents are shown at their desks only, and nothing is claimed as running.";
  return <p role="status" className="text-sm text-dim">{text}</p>;
}

function Legend() {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-faint" aria-label="Legend">
      {PROP_KINDS.map((k) => (
        <li key={k}><span className="mono text-ink">{PROP_GLYPH[k]}</span> {PROP_LABEL[k]}</li>
      ))}
      <li><span className="mono text-accent">PC</span> bay with compute</li>
      <li><span className="mono text-warn">NO PC</span> {NO_COMPUTE}</li>
    </ul>
  );
}

function ScopePanel({ floor, agents, seats, fresh }: {
  floor: StationFloor | null; agents: FloorAgent[]; seats: ReturnType<typeof placements>; fresh: boolean;
}) {
  if (!floor?.plan) return null;
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const seated = floor.agents.filter((a) => a.desk);
  const floaters = floor.agents.filter((a) => !a.desk);
  const rooms = Object.fromEntries(floor.plan.rooms.map((r) => [r.id, r.name]));
  const working = seats.filter((s) => s.working);
  return (
    <section className="glass glass-edge space-y-3 p-4">
      <p className="label">Who draws on what</p>
      {floor.compute && <p className="text-xs text-faint">{floor.compute.note}</p>}
      <p className="text-sm">{runLine(fresh, working.length)}</p>
      <ul className="space-y-1.5 text-sm">
        {seated.map((a) => (
          <li key={a.id}>
            <span className="text-ink">{nameOf(a.id)}</span>
            <span className="text-faint"> · {rooms[a.room ?? ""] ?? a.room}</span>
            <span className="mono block text-xs text-dim">{a.draws_on.length ? a.draws_on.join(", ") : "no station gear in this room"}</span>
          </li>
        ))}
      </ul>
      {floaters.length > 0 && (
        <p className="text-xs text-dim">
          {floaters.length} agent{floaters.length === 1 ? " has" : "s have"} no desk, so no room: they draw on every room&apos;s gear
          ({[...new Set(floaters.flatMap((a) => a.draws_on))].join(", ") || "none placed"}).
        </p>
      )}
    </section>
  );
}

function DraftList({ plan, agents, onChange }: { plan: FloorPlan; agents: FloorAgent[]; onChange: (p: FloorPlan) => void }) {
  const edit = (fn: (p: FloorPlan) => void) => {
    const next = structuredClone(plan);
    fn(next);
    onChange(next);
  };
  const seated = new Set(plan.props.flatMap((p) => (p.agent ? [p.agent] : [])));
  return (
    <details className="rounded-lg border border-line p-2 text-sm">
      <summary className="cursor-pointer">Everything on the draft ({plan.rooms.length + plan.hallways.length + plan.props.length + plan.bays.length})</summary>
      <ul className="mt-2 max-h-72 space-y-1.5 overflow-y-auto">
        {plan.rooms.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-2">
            <span>Room {r.name} <span className="mono text-xs text-faint">{r.w}×{r.h} at {r.x},{r.y}</span></span>
            <button type="button" className="text-xs text-bad" onClick={() => edit((p) => removeRoom(p, p.rooms.find((o) => o.id === r.id)!))}>Remove</button>
          </li>
        ))}
        {plan.hallways.map((h) => (
          <li key={h.id} className="flex items-center justify-between gap-2">
            <span>Hallway <span className="mono text-xs text-faint">{h.w}×{h.h} at {h.x},{h.y}</span></span>
            <button type="button" className="text-xs text-bad" onClick={() => edit((p) => { p.hallways = p.hallways.filter((o) => o.id !== h.id); })}>Remove</button>
          </li>
        ))}
        {plan.props.map((o) => (
          <li key={o.id} className="flex flex-wrap items-center justify-between gap-2">
            <span>{PROP_LABEL[o.kind]} <span className="mono text-xs text-faint">at {o.x},{o.y}</span></span>
            {o.kind === "desk" && (
              <select aria-label={`Agent at desk ${o.id}`} value={o.agent ?? ""} className="rounded border border-line bg-bg p-1 text-xs"
                onChange={(e) => edit((p) => { p.props.find((x) => x.id === o.id)!.agent = e.target.value || null; })}>
                <option value="">Unassigned</option>
                {agents.filter((a) => a.id === o.agent || !seated.has(a.id)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            )}
            <button type="button" className="text-xs text-bad" onClick={() => edit((p) => { p.props = p.props.filter((x) => x.id !== o.id); })}>Remove</button>
          </li>
        ))}
        {plan.bays.map((b) => (
          <li key={b.id} className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={b.pc} onChange={() => edit((p) => { const x = p.bays.find((y) => y.id === b.id)!; x.pc = !x.pc; })} />
              Bay {b.id} {b.pc ? "with PC" : <span className="text-warn">{NO_COMPUTE}</span>}
            </label>
            <button type="button" className="text-xs text-bad" onClick={() => edit((p) => { p.bays = p.bays.filter((x) => x.id !== b.id); })}>Remove</button>
          </li>
        ))}
      </ul>
    </details>
  );
}
