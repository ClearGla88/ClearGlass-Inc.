"use client";

import Link from "next/link";
import { useState } from "react";
import { Button, ErrorLine, post, useAction } from "@/components/actions";

export type Station = {
  id: string;
  capability: string;
  status: string;
  adapter_ready: boolean;
  probe_required?: boolean;
  probe_verified?: boolean;
  probe_last_event?: string | null;
  note: string;
  grants: string[];
  grant_source?: "floor" | "operator";
  placed?: number | null;
  usage: number | null;
  telemetry?: { utc_date: string; pending_tasks: number; running_tasks: number; waiting_approval_tasks: number; completed_actions_today: number; failed_actions_today: number; verification_failures_today: number } | null;
  budget?: { utc_date?: string; admitted_jobs?: number; daily_job_limit?: number; active_slots?: number; concurrency_limit?: number; thread_cpu_ns?: number; thread_cpu_limit_minutes?: number; blocked_reason?: string | null } | null;
  intel_modes?: Record<string, "read_only" | "read_write"> | null;
  cancellation_verified: boolean;
};
export type Inventory = { enabled: boolean; mode?: "floor" | "operator_grants"; stations: Station[] };

type ProbeReceipt = {
  mission: { id: string };
  tasks: { id: string; status: string; approval_id?: string | null; error?: string | null }[];
};

export function StationPanel({ data, agents, initialStation }: { data: Inventory; agents: { id: string; name: string }[]; initialStation?: string }) {
  const [selected, setSelected] = useState(data.stations.some(s => s.id === initialStation) ? initialStation! : "console");
  const [reason, setReason] = useState("");
  const [agent, setAgent] = useState("");
  const [intelMode, setIntelMode] = useState<"read_only" | "read_write">("read_only");
  const [receipt, setReceipt] = useState<ProbeReceipt | null>(null);
  const { pending, error, run } = useAction();
  const station = data.stations.find((s) => s.id === selected);
  if (!station) return <p>Station data unavailable.</p>;
  const locked = pending || !data.enabled || reason.trim().length < 8;
  return (
    <div className="space-y-4">
      {!data.enabled && <p role="status" className="text-warn">Pilot disabled. Legacy execution mode is not station-governed.</p>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        {data.stations.map((s) => (
          <button key={s.id} onClick={() => { setSelected(s.id); setReceipt(null); }} aria-pressed={s.id === selected}
            className="glass min-h-32 rounded-xl border border-line p-4 text-left">
            <p className="mono text-xs text-accent">{s.capability}</p>
            <p className="mt-2 font-semibold">{s.id.replaceAll("_", " ").toUpperCase()}</p>
            <p className="mt-2 text-sm" style={{ color: s.status === "powered" && s.adapter_ready && (!s.probe_required || s.probe_verified) ? "var(--cg-ok)" : "var(--cg-warn)" }}>{s.status}</p>
            <p className="mt-1 text-xs text-faint">{!s.adapter_ready ? "Adapter blocked" : s.probe_required ? (s.probe_verified ? "Last probe passed" : "Configured · probe required") : "Limited local adapter"}</p>
          </button>
        ))}
      </div>
      <section className="glass space-y-3 rounded-xl border border-line p-4">
        <h2 className="text-lg font-semibold">{station.capability} controls</h2>
        <p className="text-sm">{station.note}</p>
        {station.probe_required && <p className="text-xs text-faint">Latest probe: {station.probe_last_event ?? "not recorded"} · {station.probe_verified ? "Passed" : "Not verified"}</p>}
        {station.telemetry && <div className="grid grid-cols-2 gap-2 text-sm md:grid-cols-3">
          <p>Pending tasks: <strong>{station.telemetry.pending_tasks}</strong></p>
          <p>Running tasks: <strong>{station.telemetry.running_tasks}</strong></p>
          <p>Awaiting approval: <strong>{station.telemetry.waiting_approval_tasks}</strong></p>
          <p>Completed actions today: <strong>{station.telemetry.completed_actions_today}</strong></p>
          <p>Failed actions today: <strong>{station.telemetry.failed_actions_today}</strong></p>
          <p>Verification failures: <strong>{station.telemetry.verification_failures_today}</strong></p>
          <p className="col-span-full text-xs text-faint">Office-wide recorded activity · {station.telemetry.utc_date} UTC · Pending includes tasks waiting for dependencies.</p>
        </div>}
        {station.budget && <div className="grid grid-cols-2 gap-2 text-sm">
          <p>Daily admissions: <strong>{station.budget.admitted_jobs ?? "unknown"} / {station.budget.daily_job_limit ?? "unknown"}</strong></p>
          <p>Execution slots: <strong>{station.budget.active_slots ?? "unknown"} / {station.budget.concurrency_limit ?? "unknown"}</strong></p>
          <p>Measured thread CPU: <strong>{station.budget.thread_cpu_ns == null ? "unknown" : (station.budget.thread_cpu_ns / 60000000000).toFixed(3)} / {station.budget.thread_cpu_limit_minutes ?? "unknown"} min</strong></p>
          {station.budget.blocked_reason && <p role="status" className="col-span-full text-warn">{station.budget.blocked_reason}</p>}
          <p className="col-span-full text-xs text-faint">Offline, single-runtime admission limits. Thread CPU excludes child processes; already running work may finish. Owner upgrades use host configuration.</p>
        </div>}
        <p className="text-xs text-faint">Token usage and infrastructure cost: unknown · In-flight cancellation: unverified</p>
        <p className="text-sm">Grants: {station.grants.join(", ") || "none"}</p>
        <label className="block text-sm">Owner reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 block w-full rounded border border-line bg-transparent p-2" />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button disabled={locked || !station.adapter_ready} onClick={() => run(() => post(`stations/${selected}/state/powered`, { reason }))}>Power on</Button>
          <Button variant="danger" disabled={locked} onClick={() => run(() => post(`stations/${selected}/state/offline`, { reason }))}>Stop new work</Button>
          <Button disabled={locked} onClick={() => run(() => post(`stations/${selected}/state/built`, { reason }))}>Mark built</Button>
        </div>
        {selected !== "console" && <>
          <label className="block text-sm">Agent
            <select value={agent} onChange={(e) => setAgent(e.target.value)} className="mt-1 block w-full rounded border border-line bg-bg p-2">
              <option value="">Select agent</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
          {selected === "intel_cab" && <label className="block text-sm">Workspace access mode
            <select value={intelMode} onChange={(e) => setIntelMode(e.target.value as "read_only" | "read_write")} className="mt-1 block w-full rounded border border-line bg-bg p-2">
              <option value="read_only">Read only</option><option value="read_write">Read and versioned write</option>
            </select>
            <p className="text-xs text-faint">Current mode: {station.intel_modes?.[agent] ?? (station.grants.includes(agent) ? "read_only" : "none")}. Scope is the agent’s own workspace.</p>
          </label>}
          <div className="flex gap-2">
            <Button disabled={locked || !agent || !station.adapter_ready} onClick={() => run(() => post(`stations/${selected}/grants/${agent}/true`, { reason, ...(selected === "intel_cab" ? { mode: intelMode } : {}) }))}>Grant</Button>
            <Button disabled={locked || !agent} onClick={() => run(() => post(`stations/${selected}/grants/${agent}/false`, { reason }))}>Revoke</Button>
          </div>
        </>}
        {station.probe_required && (
          <section className="space-y-2 rounded-lg border border-line p-3">
            <p className="text-sm font-semibold">Governed live probe</p>
            <p className="text-xs text-faint">
              {selected === "dish" ? "Read the approved company homepage; exact operator approval required."
                : selected === "studio" ? "Generate an original blue PNG locally; not approved for listings."
                : "Run the fixed command in the configured Docker image; exact operator approval required."}
            </p>
            <Button variant="primary" disabled={locked || !agent || !station.adapter_ready || station.status !== "powered" || !station.grants.includes(agent)}
              onClick={() => {
                setReceipt(null);
                run(() => post(`stations/${selected}/probe`, { agent_id: agent, reason }), (result) => setReceipt(result as ProbeReceipt));
              }}>Run governed probe</Button>
            <p className="text-xs text-faint">The agent must already have the underlying tool permission. No approval is bypassed.</p>
            {receipt && <div role="status" className="space-y-1 text-sm">
              <p>Mission: <span className="mono">{receipt.mission.id}</span></p>
              {receipt.tasks.map((task) => <div key={task.id}>
                <p>Task: {task.status}</p>
                {task.error && <p className="text-bad">{task.error}</p>}
                {task.approval_id && <p>Approval: <span className="mono">{task.approval_id}</span></p>}
              </div>)}
              <Link href="/missions" className="mr-4 text-accent">Mission Control</Link>
              <Link href="/approvals" className="text-accent">Approval Desk</Link>
              <p className="text-xs text-faint">This receipt reflects the submission response. Follow Mission Control for later results.</p>
            </div>}
          </section>
        )}
        <ErrorLine error={error} />
      </section>
    </div>
  );
}
