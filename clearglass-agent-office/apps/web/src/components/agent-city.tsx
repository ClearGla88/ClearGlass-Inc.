"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AgentFlow } from "./agent-flow";
import Link from "next/link";
import type { CityStation } from "@/lib/types";

type CityAgent = { id:string; name:string; callsign:string; department:string; status:string; completed:number; failed:number; success:number|null; tasks:{title:string;status:string}[]; workflows:number; priority:number|null; approvals:number };
type District = {id:string;name:string};
const statusText = (status:string) => status.replaceAll("_"," ");
export function AgentCity({agents,departments,demo,halted,recentAgentIds,stationInventory,stationActivity}:{agents:CityAgent[];departments:District[];demo:boolean;halted:boolean;recentAgentIds:string[];stationInventory?:{enabled:boolean;stations:CityStation[]};stationActivity:{station:string;agent:string;at:string}[]}) {
  const router = useRouter();
  useEffect(() => {
    if (demo) return;
    const refresh = () => { if (document.visibilityState === "visible") router.refresh(); };
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [demo, router]);
  const [district,setDistrict]=useState("");
  const [selection,setSelection]=useState("");
  const visible=agents.filter(a=>!district||a.department===district);
  const selected=visible.find(a=>a.id===selection)??visible[0];
  return <section className="glass overflow-hidden p-4" aria-label="Agent city">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-xl font-semibold">Agent city</h2><p className="text-sm text-dim">Interactive operations floor and agent directory.</p></div>
    <label className="text-sm text-dim">District <select className="ml-2 max-w-full p-2" value={district} onChange={e=>{setDistrict(e.target.value);setSelection("");}}><option value="">All departments</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label></div>
    <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_19rem]">
      <div className="min-w-0">
        <AgentFlow visible={visible} selected={selected?.id} select={setSelection} demo={demo} halted={halted} recentAgentIds={recentAgentIds} stationInventory={stationInventory} stationActivity={stationActivity} />
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3" aria-label="Station controls">
          {["console","intel_cab","core","dish","studio","workbench"].map(id => {
            const station = stationInventory?.stations.find(s => s.id === id);
            const enabled = !demo && stationInventory?.enabled && !halted;
            const ready = enabled && station?.status === "powered" && station.adapter_ready &&
              (!station.probe_required || station.probe_verified);
            return <Link key={id} href={`/stations?station=${id}`} className="rounded-lg border border-line p-2 text-xs">
              <strong className="block">{id.replaceAll("_"," ").toUpperCase()}</strong>
              <span className={ready ? "text-ok" : "text-warn"}>{!station ? "Unknown" : !enabled ? "Inactive" : ready ? "Powered · ready" : station.status.replaceAll("_"," ") + " · not verified"}</span>
              <span className="block text-dim">Usage: {station?.usage ?? "unknown"} · {stationActivity.filter(a=>a.station===id).length} recent recorded actions</span>
            </Link>;
          })}
        </div>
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
