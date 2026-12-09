import type { Snapshot } from "./types";

export function recentCompletions(snap: Snapshot, live: boolean) {
  if (!live) return [];
  const asOf = Date.parse(snap.generated_at);
  if (!Number.isFinite(asOf)) return [];
  const agents = new Map(snap.agents.map((agent) => [agent.id, agent.callsign]));
  return snap.missions.flatMap((mission) => mission.tasks.flatMap((task) => {
    if (task.status !== "completed" || !task.completed_at || !agents.has(task.assignee)) return [];
    const at = Date.parse(task.completed_at);
    if (!Number.isFinite(at) || at > asOf || asOf - at > 5 * 60_000) return [];
    return [{ id: task.id, assignee: task.assignee, callsign: agents.get(task.assignee)!, title: task.title,
      mission: mission.title, mode: mission.mode, dryRun: task.output?.receipt?.mode === "dry_run", at, timestamp: task.completed_at }];
  })).sort((a, b) => b.at - a.at).slice(0, 8);
}
