import Link from "next/link";
import { getSnapshot } from "@/lib/snapshot";
import { StationFloorView, type FloorEvent } from "@/components/station-floor";
import { PageHeader } from "@/components/ui";

// Station events worth showing beside the floor, all read from the audit ledger in the snapshot.
const STATION_EVENTS = new Set([
  "action.executed", "action.failed", "station.capability.denied", "station.floor.changed", "station.floor.cleared",
]);

export default async function StationFloorPage() {
  const { snap, live, evidence } = await getSnapshot();
  const fresh = evidence.state === "live";
  const actionMap = snap.station_action_map ?? {};
  const recent: FloorEvent[] = snap.audit.events.flatMap((event) => {
    if (!STATION_EVENTS.has(event.event_type)) return [];
    const action = typeof event.payload.action_type === "string" ? event.payload.action_type : "";
    const reason = typeof event.payload.reason === "string" ? event.payload.reason : "";
    if (event.event_type.startsWith("action.")) {
      if (!actionMap[action]) return [];
      const verb = event.event_type === "action.executed" ? "used" : "failed at";
      return [{ seq: event.seq, ts: event.ts, text: `${event.actor} ${verb} the ${actionMap[action]} station (${action})` }];
    }
    if (event.event_type === "station.capability.denied") {
      return [{ seq: event.seq, ts: event.ts, text: `${event.actor} refused: ${reason}` }];
    }
    const what = event.event_type === "station.floor.cleared" ? "cleared the floor plan" : "saved the floor plan";
    return [{ seq: event.seq, ts: event.ts, text: `${event.actor} ${what}: ${reason}` }];
  }).slice(0, 10);

  return <>
    <PageHeader kicker="The layout you draw is the workflow they run" title="Station Floor">
      <Link href="/stations" className="inline-flex min-h-11 items-center rounded-lg border border-line px-3 text-sm text-dim hover:text-ink">Station power and probes</Link>
    </PageHeader>
    <StationFloorView
      key={snap.station_floor?.digest ?? "no-floor"}
      floor={snap.station_floor ?? null}
      live={live}
      fresh={fresh}
      agents={snap.agents.map((a) => ({ id: a.id, name: a.name, callsign: a.callsign, status: a.status, current_task_id: a.current_task_id }))}
      missions={snap.missions.map((m) => ({ tasks: m.tasks.map((t) => ({ id: t.id, title: t.title, action: t.action })) }))}
      actionMap={actionMap}
      recent={recent}
    />
  </>;
}
