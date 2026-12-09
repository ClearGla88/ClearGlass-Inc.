"use client";

import { useId, useState, useSyncExternalStore } from "react";
import styles from "./agent-flow.module.css";

type AgentMarker = { id: string; callsign: string; status: string };
const COLUMNS = 5;
const WIDTH = 720;
const ROW_HEIGHT = 128;
const STATUS_COLORS: Record<string, string> = {
  working: "#67e8f9", waiting_for_approval: "#fbbf24", failed: "#fb7185",
  blocked: "#fb7185", completed: "#34d399", paused: "#c4b5fd",
};

function motionAllowed() {
  return !document.hidden && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
function subscribeMotion(callback: () => void) {
  const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
  preference.addEventListener("change", callback);
  document.addEventListener("visibilitychange", callback);
  return () => {
    preference.removeEventListener("change", callback);
    document.removeEventListener("visibilitychange", callback);
  };
}

function Robot({ color }: { color: string }) {
  return <>
    <ellipse cx="0" cy="6" rx="12" ry="4" fill="#070b16" opacity=".8" />
    <path d="M-6 1v4M6 1v4M-9-5h-3v4M9-5h3v4" stroke={color} strokeWidth="2" strokeLinecap="round" />
    <rect x="-9" y="-12" width="18" height="15" rx="4" fill="#122d42" stroke={color} strokeWidth="1.6" />
    <path d="M0-12v-4m-4 10h0.5m7 0H4" stroke={color} strokeWidth="2" strokeLinecap="round" />
  </>;
}

export function AgentFlow({ visible, selected, select, demo, halted, recentAgentIds }: {
  visible: AgentMarker[]; selected?: string; select: (id: string) => void; demo: boolean; halted: boolean; recentAgentIds: string[];
}) {
  const id = useId();
  const allowMotion = useSyncExternalStore(subscribeMotion, motionAllowed, () => false);
  const [paused, setPaused] = useState(false);
  const [previewRequested, setPreviewRequested] = useState(false);
  const working = visible.filter((a) => a.status === "working").length;
  // Rehearsal never edits real or fixture status, including when refreshing into a real snapshot.
  const preview = demo && !halted && previewRequested;
  const sampleIds = new Set(preview ? visible.filter((a) => a.status === "idle").slice(0, 3).map((a) => a.id) : []);
  const recent = new Set(demo ? [] : recentAgentIds);
  const moving = !halted && !paused && allowMotion;
  const rows = Math.ceil(visible.length / COLUMNS);
  const height = Math.max(180, rows * ROW_HEIGHT + 48);

  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm font-medium text-ink">Workflow belts <span className="ml-2 text-xs font-normal text-dim">{working} working in this snapshot</span></p>
      <div className="flex flex-wrap gap-2">
        {demo && !halted && <button type="button" aria-pressed={preview} onClick={() => setPreviewRequested(!preview)}
          className="min-h-11 rounded-lg border border-line px-3 text-xs text-ink aria-pressed:border-accent">Rehearse motion</button>}
        <button type="button" aria-pressed={paused} onClick={() => setPaused(!paused)}
          className="min-h-11 rounded-lg border border-line px-3 text-xs text-ink aria-pressed:border-accent">Pause motion</button>
      </div>
    </div>
    {halted && <p className="text-sm text-warn">Emergency stop engaged. Floor motion is off.</p>}
    {preview && <p className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn">Motion rehearsal · simulated markers. Agent statuses are unchanged.</p>}
    {visible.length === 0 ? <p className="rounded-lg border border-line p-4 text-dim">No stations in this district.</p> : (
    <div tabIndex={0} role="region" aria-label="Scrollable workflow floor" className="max-h-[32rem] overflow-auto rounded-xl border border-line focus-visible:outline-2 focus-visible:outline-accent">
      <svg aria-hidden="true" viewBox={`0 0 ${WIDTH} ${height}`} width={WIDTH} height={height} className={styles.board}
        style={{ "--board-ratio": `${WIDTH} / ${height}` } as React.CSSProperties}>
        <defs>
          <pattern id={`${id}-tiles`} width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M0 24V0H24" stroke="#1c2c47" fill="none" />
          </pattern>
          <linearGradient id={`${id}-floor`} x2="0" y2="1">
            <stop stopColor="#162441"/><stop offset="1" stopColor="#0b1328"/>
          </linearGradient>
        </defs>
        <rect x="12" y="13" width="696" height={height-26} rx="22" fill={`url(#${id}-floor)`} stroke="#587397" strokeWidth="2"/>
        <rect x="20" y="20" width="680" height={height-40} rx="16" fill={`url(#${id}-tiles)`}/>
        <text x="35" y="39" fill="#d0eaff" fontSize="12" fontFamily="monospace" letterSpacing="2">CLEARGLASS / OPERATIONS FLOOR</text>
        <path d={`M43 70 V${height-33} H678 V70`} fill="none" stroke="#3b5774" strokeWidth="2"/>
        {Array.from({length:rows}, (_,row)=>{
          const y = 93 + row * ROW_HEIGHT;
          const energized = !halted && visible.slice(row * COLUMNS,(row+1)*COLUMNS).some((a) => a.status === "working" || sampleIds.has(a.id));
          const rail = `M58 ${y} H662 Q679 ${y} 679 ${y+17} Q679 ${y+34} 662 ${y+34} H58 Q41 ${y+34} 41 ${y+17} Q41 ${y} 58 ${y}Z`;
          return <g key={row} fill="none" strokeLinejoin="round">
            <path d={rail} stroke="#506787" strokeWidth="15"/><path d={rail} stroke="#0b1527" strokeWidth="12"/>
            <path d={rail} stroke={energized ? "#60ddee" : "#66809c"} strokeOpacity={energized ? .86 : .48} strokeWidth="4"
              strokeDasharray="5 11" className={energized && moving ? styles.beltRunning : undefined} data-flow-belt={energized ? "active" : "idle"}/>
            <path d={`M64 ${y-4}l6 4-6 4 M651 ${y+30}l-6 4 6 4`} stroke="#a7def3" strokeWidth="1.5"/>
          </g>;
        })}
        {visible.map((a,i)=>{
          const x = 108 + (i % COLUMNS) * 126, y = 78 + Math.floor(i / COLUMNS) * ROW_HEIGHT;
          const color = STATUS_COLORS[a.status] ?? "#a2b5ce";
          const rehearsal = sampleIds.has(a.id);
          const active = a.status === "working" || rehearsal;
          const route = `M0 17 V26 Q0 30 7 30 H40 Q49 30 49 38 V41 Q49 48 40 48 H-24 Q-32 48 -32 40 V33 Q-32 26 -24 26 H-8 Q0 26 0 17 Z`;
          return <g key={a.id} transform={`translate(${x} ${y})`} data-flow-agent={a.callsign} data-flow-status={a.status}>
            <g onClick={()=>select(a.id)} style={{cursor:"pointer"}}>
              <rect x="-48" y="-25" width="96" height="102" rx="11" fill="transparent" />
              <rect x="-39" y="-23" width="78" height="42" rx="8" fill="#0e1b31" stroke={selected === a.id ? "#e2f6ff" : "#53728b"} strokeWidth={selected === a.id ? 2 : 1}/>
              <rect x="-31" y="-19" width="62" height="13" rx="2" fill="#152642" stroke={color}/>
              <text x="0" y="-9" fill="#e9f7ff" textAnchor="middle" fontSize="10" fontFamily="monospace">{a.callsign}</text>
              <path d="M-26-2H26L30 7H-30Z" fill="#304463"/>
              <circle cx="27" cy="12" r="3.8" fill={color} />
            </g>
            {active && moving ? <g data-flow-motion={rehearsal?"rehearsal":"snapshot"} pointerEvents="none">
              <animateMotion path={route} dur={`${4.6 + (i % 4) * .52}s`} begin="0s" repeatCount="indefinite"/>
              <Robot color={rehearsal?"#e9b6ff":color}/>
            </g> : <g transform="translate(0 15)" pointerEvents="none"><Robot color={color}/></g>}
            {recent.has(a.id) && <g data-flow-parcel="recorded-completion" pointerEvents="none">
              {moving && <animateMotion path="M-29 46 H37 H-29" dur="5s" begin="0s" repeatCount="indefinite"/>}
              <rect x={moving ? -4 : -33} y={moving ? -3 : 43} rx="2" width="8" height="6" fill="#b8f58a" stroke="#284426"/>
            </g>}
            <text x="0" y="71" fill={color} textAnchor="middle" fontSize="10" fontFamily="monospace" letterSpacing=".4" pointerEvents="none">{a.status.replaceAll("_"," ")}</text>
          </g>;
        })}
      </svg>
    </div>)}
    <p className="text-xs text-dim">Belts illustrate workflow. Agents marked working move; idle, paused and approval-waiting agents stay at their stations. Motion reflects the current snapshot, not physical movement or live traffic. Reduced-motion settings are respected.</p>
  </div>;
}
