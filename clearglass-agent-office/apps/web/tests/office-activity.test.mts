import assert from "node:assert/strict";
import test from "node:test";
import { recentCompletions } from "../src/lib/office-activity.ts";

const asOf = Date.parse("2026-12-09T11:00:00Z");
const iso = (age: number) => new Date(asOf - age).toISOString();
const task = (id: string, age: number, status = "completed", assignee = "a") => ({
  id, assignee, title: id, status, completed_at: iso(age),
});

function snapshot(tasks: ReturnType<typeof task>[]) {
  return {generated_at: iso(0), agents: [{id:"a",callsign:"CG-01"}],
    missions: [{title:"Test mission",mode:"simulation",tasks}]} as unknown as Parameters<typeof recentCompletions>[0];
}

test("only recorded, assigned completions from the current window are shown", () => {
  const snap = snapshot([
    task("old", 300001), task("future", -1), task("no-agent", 0, "completed", "unknown"),
    task("pending", 1000, "waiting_approval"), task("failed", 1000, "failed"),
    task("boundary", 300000), task("new", 0),
  ]);
  assert.deepEqual(recentCompletions(snap, true).map(x=>x.id), ["new","boundary"]);
  assert.deepEqual(recentCompletions(snap, false), []);
  assert.deepEqual(recentCompletions({...snap,generated_at:"invalid"}, true), []);
});

test("a burst is limited to the latest eight and retains mode and actor evidence", () => {
  const records = recentCompletions(snapshot(Array.from({length:10}, (_,i)=>task(String(i),1000-i))), true);
  assert.deepEqual(records.map(x=>x.id), ["9","8","7","6","5","4","3","2"]);
  assert.equal(records[0].mode,"simulation");
  assert.equal(records[0].callsign,"CG-01");
  const dryRun = {...task("dry",0), output:{receipt:{mode:"dry_run"}}};
  assert.equal(recentCompletions(snapshot([dryRun]), true)[0].dryRun,true);
  assert.equal(recentCompletions(snapshot([task("internal",0)]), true)[0].dryRun,false);
});
