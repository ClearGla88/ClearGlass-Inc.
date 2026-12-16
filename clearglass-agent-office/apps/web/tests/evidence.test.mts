import assert from "node:assert/strict";
import test from "node:test";
import {
  FRESH_FOR_MS, MAX_CLOCK_SKEW_MS, auditChip, classifyEvidence, evidenceChip, evidenceNotice,
} from "../src/lib/evidence.ts";

const now = Date.parse("2026-12-16T12:00:00Z");
const at = (ageMs: number) => new Date(now - ageMs).toISOString();
const OK = "var(--cg-ok)";

test("the committed demo snapshot is sample data, whatever its timestamp says", () => {
  for (const stamp of [at(0), at(FRESH_FOR_MS * 100), "invalid", undefined]) {
    assert.equal(classifyEvidence(false, stamp, now).state, "sample");
  }
});

test("an API snapshot is live only while its timestamp is fresh", () => {
  assert.equal(classifyEvidence(true, at(0), now).state, "live");
  assert.equal(classifyEvidence(true, at(FRESH_FOR_MS), now).state, "live");
  assert.equal(classifyEvidence(true, at(FRESH_FOR_MS + 1), now).state, "stale");
  assert.equal(classifyEvidence(true, at(-MAX_CLOCK_SKEW_MS), now).state, "live");
  assert.equal(classifyEvidence(true, at(-MAX_CLOCK_SKEW_MS - 1), now).state, "stale");
  for (const bad of ["invalid", "", undefined, null, 42]) {
    const e = classifyEvidence(true, bad, now);
    assert.equal(e.state, "stale");
    assert.equal(e.ageMs, null);
  }
  const old = classifyEvidence(true, at(3 * 3_600_000), now);
  assert.equal(old.ageMs, 3 * 3_600_000);
  assert.match(old.reason, /180 min/);
});

test("the header chip is green only for live evidence", () => {
  assert.deepEqual(evidenceChip(classifyEvidence(true, at(0), now)), { text: "live api", color: OK });
  const stale = evidenceChip(classifyEvidence(true, at(FRESH_FOR_MS + 1), now));
  const sample = evidenceChip(classifyEvidence(false, at(0), now));
  assert.equal(sample.text, "SAMPLE, NOT LIVE");
  assert.match(stale.text, /stale/i);
  assert.notEqual(stale.color, OK);
  assert.notEqual(sample.color, OK);
});

test("an API failure note never replaces the sample-data warning", () => {
  const sample = classifyEvidence(false, at(0), now);
  for (const note of [null, "API unreachable; showing the offline snapshot.", "API returned 503; showing the offline snapshot."]) {
    const text = evidenceNotice(sample, note);
    assert.ok(text, "sample data must always carry a notice");
    assert.match(text, /SAMPLE, NOT LIVE/);
    assert.match(text, /fictional/i);
    if (note) assert.ok(text.includes(note), "the reason is kept alongside the warning");
  }
});

test("a stale API snapshot says its lights show UNKNOWN; live data needs no notice", () => {
  const text = evidenceNotice(classifyEvidence(true, at(20 * 60_000), now), null);
  assert.ok(text);
  assert.match(text, /STALE/);
  assert.match(text, /UNKNOWN/);
  assert.match(text, /20 min/);
  assert.equal(evidenceNotice(classifyEvidence(true, at(0), now), null), null);
});

test("the audit chip shows green only when the chain was verified in a live snapshot", () => {
  const live = classifyEvidence(true, at(0), now);
  const stale = classifyEvidence(true, at(FRESH_FOR_MS + 1), now);
  const sample = classifyEvidence(false, at(0), now);
  const verified = { ok: true, count: 7, broken_at: null };
  const broken = { ok: false, count: 7, broken_at: 3 };
  assert.deepEqual(auditChip(live, verified), { text: "audit verified · 7", color: OK });
  for (const e of [stale, sample]) {
    const chip = auditChip(e, verified);
    assert.notEqual(chip.color, OK);
    assert.match(chip.text, /unknown/i);
  }
  for (const e of [live, stale, sample]) {
    assert.deepEqual(auditChip(e, broken), { text: "audit broken at #3 · 7", color: "var(--cg-bad)" });
  }
});
