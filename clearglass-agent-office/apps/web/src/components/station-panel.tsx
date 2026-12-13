"use client";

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
  usage: number | null;
  cancellation_verified: boolean;
};
export type Inventory = { enabled: boolean; stations: Station[] };

export function StationPanel({ data, agents }: { data: Inventory; agents: { id: string; name: string }[] }) {
  const [selected, setSelected] = useState("console");
  const [reason, setReason] = useState("");
  const [agent, setAgent] = useState("");
  const { pending, error, run } = useAction();
  const station = data.stations.find((s) => s.id === selected);
  if (!station) return <p>Station data unavailable.</p>;
  const locked = pending || !data.enabled || reason.trim().length < 8;
  return (
    <div className="space-y-4">
      {!data.enabled && <p role="status" className="text-warn">Pilot disabled. Legacy execution mode is not station-governed.</p>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        {data.stations.map((s) => (
          <button key={s.id} onClick={() => setSelected(s.id)} aria-pressed={s.id === selected}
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
        <p className="text-xs text-faint">Usage: unknown · In-flight cancellation: unverified</p>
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
          <div className="flex gap-2">
            <Button disabled={locked || !agent || !station.adapter_ready} onClick={() => run(() => post(`stations/${selected}/grants/${agent}/true`, { reason }))}>Grant</Button>
            <Button disabled={locked || !agent} onClick={() => run(() => post(`stations/${selected}/grants/${agent}/false`, { reason }))}>Revoke</Button>
          </div>
        </>}
        <ErrorLine error={error} />
      </section>
    </div>
  );
}
