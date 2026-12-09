"use client";
import { useState } from "react";

type CityAgent = { id:string; name:string; callsign:string; department:string; status:string; completed:number; failed:number; success:number|null; tasks:{title:string;status:string}[]; workflows:number; priority:number|null; approvals:number };
type District = {id:string;name:string};
const statusText = (status:string) => status.replaceAll("_"," ");
function color(status:string) {
  if(status==="working") return "#67e8f9";
  if(status==="waiting_for_approval") return "#fbbf24";
  if(status==="failed" || status==="blocked") return "#fb7185";
  if(status==="completed") return "#34d399";
  if(status==="paused") return "#c4b5fd";
  return "#94a3b8";
}
export function AgentCity({agents,departments}:{agents:CityAgent[];departments:District[]}) {
  const [district,setDistrict]=useState("");
  const [selection,setSelection]=useState("");
  const visible=agents.filter(a=>!district||a.department===district);
  const selected=visible.find(a=>a.id===selection)??visible[0];
  const columns=5, width=720, height=Math.max(220,Math.ceil(visible.length/columns)*104+70);
  return <section className="glass overflow-hidden p-4" aria-label="Agent city">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-xl font-semibold">Agent city</h2><p className="text-sm text-dim">Interactive isometric directory · layout is illustrative, not physical infrastructure.</p></div>
    <label className="text-sm text-dim">District <select className="ml-2 max-w-full p-2" value={district} onChange={e=>{setDistrict(e.target.value);setSelection("");}}><option value="">All departments</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label></div>
    <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_19rem]">
      <div className="min-w-0">
        <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} className="w-full rounded-xl border border-line bg-[#070b18]" style={{maxHeight:650}}>
          <defs><pattern id="city-grid" width="36" height="36" patternUnits="userSpaceOnUse"><path d="M0 18 18 0 36 18 18 36Z" fill="none" stroke="#26314b" strokeWidth=".6"/></pattern></defs>
          <rect width={width} height={height} fill="url(#city-grid)"/>
          {visible.map((a,i)=>{
            const x=75+(i%columns)*142,y=70+Math.floor(i/columns)*104,h= a.status==="working"?52:34,c=color(a.status);
            return <g key={a.id} transform={`translate(${x} ${y})`} onClick={()=>setSelection(a.id)} style={{cursor:"pointer"}}>
              <polygon points="0,-30 58,0 0,30 -58,0" fill="#141c32" stroke={selected?.id===a.id?"#ffffff":"#475569"}/>
              <polygon points={`-28,0 0,14 0,${14-h} -28,${-h}`} fill="#19294c" stroke={c}/>
              <polygon points={`0,14 28,0 28,${-h} 0,${14-h}`} fill="#241d49" stroke={c}/>
              <polygon points={`0,${-14-h} 28,${-h} 0,${14-h} -28,${-h}`} fill="#394b76" stroke={c}/>
              <circle cx="0" cy={-h-15} r="4" fill={c}/>
              <text x="0" y="43" fill="#e6edf5" fontSize="11" textAnchor="middle">{a.callsign}</text>
            </g>;
          })}
        </svg>
        <p className="mt-2 text-xs text-dim">Building height indicates working status only; no workload or network traffic is inferred. Select an agent below or tap a building.</p>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3" aria-label="Select an agent">
          {visible.map(a=><button type="button" key={a.id} aria-pressed={selected?.id===a.id} onClick={()=>setSelection(a.id)} className="min-h-11 rounded-lg border border-line p-2 text-left text-xs text-ink aria-pressed:border-accent aria-pressed:bg-accent/10"><span className="block font-semibold">{a.callsign} · {a.name}</span><span className="text-dim">{statusText(a.status)}</span></button>)}
        </div>
      </div>
      <aside className="glass p-4" aria-live="polite">{selected?<><h3 className="text-lg font-semibold">{selected.name}</h3><p className="text-sm text-dim">{selected.callsign} · {statusText(selected.status)}</p>
        <dl className="mt-4 space-y-2 text-sm">{[["Completed",selected.completed],["Failed",selected.failed],["Success rate",selected.success===null?"Not measured":(selected.success*100).toFixed(1)+"%"],["Active missions",selected.workflows],["Priority",selected.priority??"Not assigned"],["Pending approvals",selected.approvals],["Cost","Not measured"],["AI model","Not exposed"],["Confidence","Not measured"]].map(([k,v])=><div key={k} className="flex justify-between gap-2"><dt className="text-dim">{k}</dt><dd>{v}</dd></div>)}</dl>
        <h4 className="mt-4 font-semibold">Assigned tasks in active missions</h4>{selected.tasks.length?<ul className="mt-2 space-y-2 text-sm">{selected.tasks.map((t,i)=><li key={i}>{t.title}<span className="block text-xs text-dim">{statusText(t.status)}</span></li>)}</ul>:<p className="mt-2 text-sm text-dim">No assigned tasks in active missions.</p>}</>:<p className="text-dim">No agents in this district.</p>}</aside>
    </div>
  </section>;
}
