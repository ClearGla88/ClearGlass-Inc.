import assert from "node:assert/strict";
import test from "node:test";
import {
  NO_COMPUTE, computeLine, emptyPlan, placements, runLine, slug, supplying, toRequest, type FloorPlan,
} from "../src/lib/station-floor.ts";

function floor(): FloorPlan {
  const plan = emptyPlan(20, 12);
  plan.rooms = [
    { id: "lab", name: "Lab", x: 0, y: 0, w: 8, h: 6, surface: "tile" },
    { id: "library", name: "Library", x: 12, y: 0, w: 8, h: 6, surface: "carpet" },
  ];
  plan.props = [
    { id: "core-near", kind: "core", x: 1, y: 1, agent: null },
    { id: "core-far", kind: "core", x: 7, y: 5, agent: null },
    { id: "dish-lib", kind: "dish", x: 13, y: 1, agent: null },
    { id: "desk-a", kind: "desk", x: 2, y: 2, agent: "a" },
    { id: "desk-b", kind: "desk", x: 14, y: 3, agent: "b" },
  ];
  plan.bays = [{ id: "bay-1", x: 5, y: 4, pc: true }];
  return plan;
}

const MAP = { "memory.write_task": "core", "research.collect": "dish", "docs.draft": "" };
const missions = [{ tasks: [
  { id: "t-core", title: "Write memory", action: { type: "memory.write_task", params: {} } },
  { id: "t-web", title: "Collect sources", action: { type: "research.collect", params: {} } },
  { id: "t-doc", title: "Draft a doc", action: { type: "docs.draft", params: {} } },
] }];
const agent = (id: string, status: "idle" | "working", task: string | null = null) =>
  ({ id, status, current_task_id: task });

test("gear is room-scoped and an agent with no desk draws on the whole station", () => {
  const plan = floor();
  assert.deepEqual(supplying(plan, "a", "dish"), []);
  assert.deepEqual(supplying(plan, "b", "dish").map((p) => p.id), ["dish-lib"]);
  assert.deepEqual(supplying(plan, "nobody", "core").map((p) => p.id).sort(), ["core-far", "core-near"]);
});

test("without live evidence every seated agent stays at its desk and claims no work", () => {
  const plan = floor();
  const working = [agent("a", "working", "t-core"), agent("b", "working", "t-web")];
  for (const p of placements(plan, working, missions, MAP, false)) {
    assert.equal(p.at, "desk");
    assert.equal(p.working, false);
  }
});

test("a live run walks the agent to the nearest workstation in its scope", () => {
  const [a] = placements(floor(), [agent("a", "working", "t-core")], missions, MAP, true);
  assert.deepEqual([a.at, a.x, a.y, a.station, a.working], ["workstation", 1, 1, "core", true]);
  assert.equal(a.taskTitle, "Write memory");
});

test("a live run without a station keeps the agent at its desk, working", () => {
  const [a] = placements(floor(), [agent("a", "working", "t-doc")], missions, MAP, true);
  assert.deepEqual([a.at, a.working, a.x, a.y], ["desk", true, 2, 2]);
});

test("no prop in scope means no walk: the floor never shows a trip the gate would refuse", () => {
  const [a] = placements(floor(), [agent("a", "working", "t-web")], missions, MAP, true);
  assert.equal(a.at, "desk");
});

test("idle agents and agents with no desk are not shown working", () => {
  const out = placements(floor(), [agent("a", "idle"), agent("nobody", "working", "t-core")], missions, MAP, true);
  assert.deepEqual(out.map((p) => [p.agentId, p.at, p.working]), [["a", "desk", false]]);
});

test("compute says NO COMPUTE until a bay has a PC", () => {
  const plan = floor();
  assert.equal(computeLine(plan).ready, true);
  plan.bays = [{ id: "bay-1", x: 5, y: 4, pc: false }];
  assert.deepEqual(computeLine(plan), { ready: false, text: NO_COMPUTE });
  plan.bays = [];
  assert.equal(computeLine(plan).text, NO_COMPUTE);
});

test("the run line claims nothing either way without fresh evidence", () => {
  assert.equal(runLine(false, 0), "No live evidence, so run state is not shown.");
  assert.equal(runLine(false, 3), "No live evidence, so run state is not shown.");
  assert.equal(runLine(true, 0), "No live run on the floor.");
  assert.equal(runLine(true, 1), "1 live run on the floor.");
  assert.equal(runLine(true, 2), "2 live runs on the floor.");
});

test("ids are slugged and unique, and requests drop derived rooms", () => {
  assert.equal(slug("Research Library", new Set()), "research-library");
  assert.equal(slug("Lab", new Set(["lab"])), "lab-2");
  assert.equal(slug("!!!", new Set()), "item");
  const plan = floor();
  plan.props[0] = { ...plan.props[0], room: "lab" };
  const body = toRequest(plan);
  assert.equal("room" in body.props[0], false);
});
