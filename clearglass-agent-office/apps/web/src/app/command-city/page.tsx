import Link from "next/link";
import { getSnapshot } from "@/lib/snapshot";
import { AgentCity } from "@/components/agent-city";
import { recentCompletions } from "@/lib/office-activity";

export default async function CommandCity() {
  const { snap, live, evidence } = await getSnapshot();
  // Recent work is drawn only from fresh API evidence; a stale snapshot's "recent" is not recent.
  const fresh = evidence.state === "live";
  const completions = recentCompletions(snap, fresh);
  const stationInventory = live ? snap.station_inventory : undefined;
  const actionMap = live ? snap.station_action_map ?? {} : {};
  const snapshotTime = Date.parse(snap.generated_at);
  const stationActivity = fresh && stationInventory?.enabled && Number.isFinite(snapshotTime)
    ? snap.audit.events.flatMap(event => {
        const action = event.payload.action_type;
        const age = snapshotTime - Date.parse(event.ts);
        if (event.event_type !== "action.executed" || event.actor_type !== "agent" ||
            typeof action !== "string" || !Number.isFinite(age) || age < 0 || age > 300_000) return [];
        const station = actionMap[action] ?? "console";
        return [{ station, agent: event.actor, at: event.ts }];
      })
    : [];
  const agents = snap.agents.map(a => {
    const missions = snap.missions.filter(m => m.status === "active" && m.tasks.some(t => t.assignee === a.id));
    const tasks = missions.flatMap(m => m.tasks.filter(t => t.assignee === a.id));
    const total = a.metrics.tasks_completed + a.metrics.tasks_failed;
    return { id:a.id, name:a.name, callsign:a.callsign, department:a.department, status:a.status,
      completed:a.metrics.tasks_completed, failed:a.metrics.tasks_failed,
      success:total ? a.metrics.tasks_completed / total : null,
      tasks:tasks.map(t=>({title:t.title,status:t.status})),
      workflows:missions.length, priority:missions.length ? Math.min(...missions.map(m=>m.priority)) : null,
      approvals:snap.approvals.filter(p=>p.status==="pending" && p.action.agent_id===a.id).length };
  });
  const metrics = [
    ["Active agents", snap.kpis.agents.active], ["Active missions",snap.missions.filter(m=>m.status==="active").length],
    ["Pending approvals",snap.kpis.approvals.pending], ["Office alerts",snap.alerts.length],
    ["Daily revenue","Not measured here"], ["Cost usage","Not measured here"], ["Profit margin","Not measured here"],
    ["SLA health","Not measured"], ["API performance","Not measured"], ["Customer health","Not measured"]
  ] as const;
  return <div className="space-y-5">
    <header><p className="mono text-xs tracking-widest text-accent">CLEARGLASS INC. / COMMAND CITY</p>
      <h1 className="mt-2 text-3xl font-semibold">Enterprise command center</h1>
      <p className="mt-2 text-dim">See Through Everything · {fresh ? "API snapshot" : live ? "STALE API snapshot" : "SAMPLE, NOT LIVE · fictional demo snapshot"} · {snap.generated_at}</p>
      {live && <p className="mt-1 text-sm text-ink">{snap.auto_start?.enabled ? (snap.emergency.halted ? "Auto-start paused by emergency stop" : "Auto-start enabled · internal eligible jobs") : "Auto-start off · manual advance"}</p>}
      <p className="mt-1 text-sm text-dim">{live ? "Read-only snapshots refresh every 30 seconds while visible. This is not streaming telemetry." : "The offline snapshot does not refresh. Rehearse motion to preview the floor without running agents."}</p>
    </header>
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">{metrics.map(([name,value])=>
      <div className="glass p-4" key={name}><p className="text-xs text-dim">{name}</p><p className="mt-2 text-lg font-semibold">{value}</p></div>)}</div>
    <AgentCity stationInventory={stationInventory} stationActivity={stationActivity} demo={!live} recentAgentIds={[...new Set(completions.map((entry)=>entry.assignee))]} halted={snap.emergency.halted} agents={agents} departments={snap.departments.map(d=>({id:d.id,name:d.name}))} />
    <section className="glass p-4" aria-label="Recent task completions">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold">Recent task completions</h2>
        <Link href="/missions" className="text-sm text-accent">Open Mission Control</Link>
      </div>
      <p className="mt-1 text-sm text-dim">Completed work from the last five minutes of this snapshot. Lime parcels mark recorded completion, not an agent currently working.</p>
      {completions.length ? <ol className="mt-3 space-y-2">{completions.map(entry=>
        <li key={entry.id} className="rounded-lg border border-line p-2 text-sm">
          <strong>{entry.title}</strong>{entry.dryRun && <span className="ml-2 rounded border border-warn/40 px-2 py-0.5 text-xs text-warn">Dry run · nothing sent</span>}
          <p className="text-xs text-dim">{entry.callsign} · {entry.mission} · policy mode: {entry.mode.replaceAll("_"," ")} · <time dateTime={entry.timestamp}>{new Date(entry.at).toISOString().slice(11,19)} UTC</time></p>
        </li>)}</ol> : <p className="mt-3 text-sm text-dim">{fresh ? "No verified task completions in this window." : live ? "Recent completions need a fresh snapshot." : "Recent completions require a connected runtime."}</p>}
    </section>
    <div className="grid gap-4 md:grid-cols-3">
      <section className="glass p-4"><h2 className="font-semibold">Operations</h2><p className="mt-2 text-sm text-dim">Review mission dependencies and payload-bound approvals in the existing governed console.</p><Link className="mt-3 inline-block text-accent" href="/missions">Mission control</Link><Link className="ml-4 text-accent" href="/approvals">Approval desk</Link></section>
      <section className="glass p-4"><h2 className="font-semibold">Security and governance</h2><p className="mt-2 text-sm text-dim">Audit chain: {snap.audit.verify.ok?"reported valid":"reported invalid"} · {snap.audit.verify.count} events. SIEM and vulnerability feeds not connected here.</p><Link className="mt-3 inline-block text-accent" href="/audit">Audit ledger</Link><Link className="ml-4 text-accent" href="/briefing">Security review</Link></section>
      <section className="glass p-4"><h2 className="font-semibold">Business operations</h2><p className="mt-2 text-sm text-dim">Revenue evidence and released tickets remain in the existing revenue floor.</p><Link className="mt-3 inline-block text-accent" href="/revenue">Revenue floor</Link></section>
    </div>
  </div>;
}
