// Saved state: what Agent City keeps across a reload, a closed tab or another device.
//
// It is kept in the claude.ai `db` store, inside the viewer's own data/users/<id>/ subtree,
// which nobody else on the artifact can read. Three things are saved: each source's last good
// reading, the agent-feed snapshot history and a bounded event log. View settings (layer,
// filter, open panel, sky) are kept in this browser only, by prefs.js.
//
// A restored item is always labelled as saved. It never counts as a read made in this
// session, and its freshness is still judged from its own timestamp.
//
// Runtime rules followed here (contract 0.2.111):
// - No write before a snapshot with fromCache false has answered.
// - One write at a time per document, and only when its data changed.
// - The list saved is merged with the latest definitive snapshot, never with a cached one.
// - Loading has a 10 s limit. After that the page says the saved state can't be reached
//   yet, and keeps working without it.
//
// Clearing does not delete the documents. It replaces them with empty ones that carry a clear
// marker ({gen, at}). Every save carries the newest marker it knows and leaves out anything
// older than it, so a view that still holds older data, in another tab or on another device,
// learns of the clear and doesn't save that data back.
import { parseCityFeed, parseSourceBody } from "./feed.js";
import { SOURCE_KINDS, ROSTER } from "./roster.js";
import { parseTime } from "./freshness.js";

export const SCHEMA = 1;
export const DOC_MAIN = "agent-city";
export const DOC_FEED = "agent-city-feed";
export const MAX_SAVED_EVENTS = 200;
export const MAX_SAVED_FEED = 10;
export const MAX_DOC_BYTES = 200 * 1024; // the store refuses documents over 256 KiB

const LEVELS = new Set(["info", "ok", "warn", "bad"]);
const KIND_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const UID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const AGENT_IDS = new Set(ROSTER.map((r) => r.id));

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isoOrNull = (v) => (parseTime(v) === null ? null : v);
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

export function sanitizeEvent(raw) {
  if (!isObj(raw) || typeof raw.text !== "string" || typeof raw.uid !== "string" || !UID_RE.test(raw.uid)) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const e = { uid: raw.uid, at, kind: KIND_RE.test(raw.kind) ? raw.kind : "event", text: raw.text.slice(0, 300),
    level: LEVELS.has(raw.level) ? raw.level : "info" };
  if (SOURCE_KINDS.includes(raw.source)) e.source = raw.source;
  if (AGENT_IDS.has(raw.agent)) e.agent = raw.agent;
  return e;
}

export function sanitizeReading(kind, raw) {
  if (!isObj(raw) || raw.evidence?.simulated) return null;
  let body;
  try { body = parseSourceBody(kind, raw); } catch { return null; }
  const r = { kind, as_of: body.as_of, mode: body.mode, metrics: body.metrics };
  if (Number.isFinite(raw.latency_ms) && raw.latency_ms >= 0) r.latency_ms = Math.round(raw.latency_ms);
  if (isObj(raw.evidence)) {
    const ev = raw.evidence;
    r.evidence = {
      source: typeof ev.source === "string" ? ev.source.slice(0, 200) : null,
      requested_at: isoOrNull(ev.requested_at),
      responded_at: isoOrNull(ev.responded_at),
      response_sha256: typeof ev.response_sha256 === "string" && /^[0-9a-f]{64}$/.test(ev.response_sha256) ? ev.response_sha256 : null,
      simulated: false,
    };
  }
  return r;
}

export function sanitizeFeedEntry(raw) {
  if (!isObj(raw) || !isObj(raw.feed) || raw.feed.simulated) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  let feed;
  try { feed = parseCityFeed(raw.feed); } catch { return null; }
  if (feed.simulated) return null;
  return { at, feed };
}

const feedKey = (e) => `${e.at}|${e.feed.generated_at}`;

// A clear marker: gen counts clears, at is when the last one was made (ms). Pure.
export function cleanClear(raw) {
  if (!isObj(raw)) return null;
  const gen = Number(raw.gen);
  const at = Number(raw.at);
  return Number.isInteger(gen) && gen > 0 && Number.isFinite(at) && at > 0 ? { gen, at } : null;
}

// True when clear marker a is newer than b (b may be null). The higher generation wins, so a
// clear made from what a view has read is newer than that, whatever its clock says.
export function isNewerClear(a, b) {
  return Boolean(a) && (!b || a.gen > b.gen || (a.gen === b.gen && a.at > b.at));
}

const newestClear = (a, b) => (isNewerClear(b, a) ? b : a ?? null);

// What this view would save now. Pure. Items older than `since` (a clear) are left out, and
// the newest clear this view knows goes with both documents.
export function savedFromState(state, { since = 0, clear = null } = {}) {
  const sources = {};
  for (const kind of SOURCE_KINDS) {
    const r = state.sources[kind]?.last_good;
    const clean = r ? sanitizeReading(kind, r) : null;
    if (clean && parseTime(clean.as_of) > since) sources[kind] = clean;
  }
  const events = state.events
    .filter((e) => !e.silent && !e.transient && e.at > since)
    .map(sanitizeEvent).filter(Boolean)
    .slice(-MAX_SAVED_EVENTS);
  const entries = state.history
    .filter((h) => h.at > since)
    .map(sanitizeFeedEntry).filter(Boolean)
    .slice(-MAX_SAVED_FEED);
  const main = { schema: SCHEMA, sources, events };
  const feed = { schema: SCHEMA, entries };
  const mark = cleanClear(clear);
  if (mark) { main.clear = mark; feed.clear = mark; }
  return { main, feed };
}

// Union of what the store holds and what this view has. Newest reading per source wins;
// events and snapshots are joined by identity, oldest dropped first. The newest clear marker
// of the two is kept, and nothing from before it survives. Pure.
export function mergeMain(remote, local) {
  const clear = newestClear(cleanClear(remote?.clear), cleanClear(local?.clear));
  const cut = clear?.at ?? 0;
  const keep = (r) => (r && parseTime(r.as_of) > cut ? r : null);
  const out = { schema: SCHEMA, sources: {}, events: [] };
  for (const kind of SOURCE_KINDS) {
    const a = keep(remote?.sources?.[kind] ? sanitizeReading(kind, remote.sources[kind]) : null);
    const b = keep(local?.sources?.[kind] ?? null);
    const pick = !a ? b : !b ? a : parseTime(b.as_of) >= parseTime(a.as_of) ? b : a;
    if (pick) out.sources[kind] = pick;
  }
  const byUid = new Map();
  const remoteEvents = Array.isArray(remote?.events) ? remote.events.map(sanitizeEvent).filter(Boolean) : [];
  for (const e of [...remoteEvents, ...(local?.events ?? [])]) if (e.at > cut) byUid.set(e.uid, e);
  out.events = [...byUid.values()].sort((x, y) => x.at - y.at || (x.uid < y.uid ? -1 : 1)).slice(-MAX_SAVED_EVENTS);
  if (clear) out.clear = clear;
  return out;
}

export function mergeFeed(remote, local) {
  const clear = newestClear(cleanClear(remote?.clear), cleanClear(local?.clear));
  const cut = clear?.at ?? 0;
  const byKey = new Map();
  const remoteEntries = Array.isArray(remote?.entries) ? remote.entries.map(sanitizeFeedEntry).filter(Boolean) : [];
  for (const e of [...remoteEntries, ...(local?.entries ?? [])]) if (e.at > cut) byKey.set(feedKey(e), e);
  const out = { schema: SCHEMA, entries: [...byKey.values()].sort((x, y) => x.at - y.at).slice(-MAX_SAVED_FEED) };
  if (clear) out.clear = clear;
  return out;
}

// Drop the oldest list items until the document fits under the store's size limit.
export function fitToSize(doc, listKey, maxBytes = MAX_DOC_BYTES) {
  const out = { ...doc, [listKey]: [...(doc[listKey] ?? [])] };
  while (out[listKey].length && bytes(out) > maxBytes) out[listKey].shift();
  return out;
}

const isEmptyMain = (d) => !Object.keys(d.sources).length && !d.events.length;
const isEmptyFeed = (d) => !d.entries.length;

const WRITE_STOPS = {
  invalid_argument: ["readonly", "the store refused the save: this viewer may not be allowed to save here"],
  quota_exceeded: ["full", "the store is full, so nothing new is saved"],
  revoked: ["unavailable", "this view lost its connection to the store"],
  not_granted: ["unavailable", "this view was not granted storage"],
  capability_disabled: ["unavailable", "storage is not usable in this view"],
  capability_removed: ["unavailable", "storage is not usable in this view"],
  transform_error: ["readonly", "the store could not take this data"],
};

export function startPersistence(store, { claude = globalThis.window?.claude, session, timeoutMs = 10_000,
  debounceMs = 1500, now = () => Date.now() } = {}) {
  const docs = { main: null, feed: null };
  const remote = { main: null, feed: null };
  const definitive = { main: false, feed: false };
  const lastSaved = { main: null, feed: null };
  const inflight = { main: null, feed: null };
  const again = { main: false, feed: false };
  const retried = { main: false, feed: false };
  const restored = { events: 0, readings: 0, snapshots: 0 };
  let writesEnabled = false;
  let stopped = false;
  let blocked = false;
  let announced = false;
  let since = 0;
  let known = null; // the newest clear marker this view has seen or made
  let newer = false; // the store holds data from a newer version of this page
  let timer = 0;
  const unsubs = [];

  store.setPersist({ status: "connecting", detail: null });
  const waitTimer = setTimeout(() => {
    if (!stopped && !writesEnabled && !blocked) {
      store.setPersist({ status: "waiting", detail: "the saved state can't be reached yet; still trying" });
      store.log("persist", "Saved state can't be reached yet. The city works without it and keeps trying.", { level: "warn" });
    }
  }, timeoutMs);

  function unavailable(detail) {
    blocked = true;
    clearTimeout(waitTimer);
    store.setPersist({ status: "unavailable", detail });
    store.log("persist", `Saved state unavailable: ${detail}. Readings and the event log from this visit are not kept after a reload.`, { level: "warn" });
  }

  function onSnap(which, snap) {
    if (stopped) return;
    const body = snap.exists ? snap.data() : null;
    if (body && Number(body.schema) > SCHEMA) {
      if (!blocked) {
        blocked = true;
        newer = true;
        writesEnabled = false;
        clearTimeout(waitTimer);
        store.setPersist({ status: "newer", detail: "saved by a newer version of this page, so it is not overwritten" });
        store.log("persist", "Saved state comes from a newer version of this page: it is left untouched.", { level: "warn" });
      }
      return;
    }
    const mark = cleanClear(body?.clear);
    if (isNewerClear(mark, known)) adoptClear(mark);
    // Hydrate only while this view is starting: later changes from other tabs are merged
    // into what gets saved, but not replayed onto this screen.
    if (body && !definitive[which]) {
      const added = store.hydrate(which === "main" ? { main: body } : { feed: body });
      restored.events += added.events;
      restored.readings += added.readings;
      restored.snapshots += added.snapshots;
    }
    if (snap.metadata?.fromCache) return;
    remote[which] = body;
    if (!definitive[which]) {
      definitive[which] = true;
      if (which === "main" && body?.saved_at && !isEmptyMain(mergeMain(body, null))) store.setPersist({ restoredFrom: body.saved_at });
    }
    if (definitive.main && definitive.feed && !writesEnabled && !blocked) {
      writesEnabled = true;
      clearTimeout(waitTimer);
      store.setPersist({ status: "ready", detail: null });
      announce();
      schedule();
    }
    // A save from a view that had not seen the newest clear landed after it. Saving again puts
    // the clear back and leaves out what it removed.
    if (writesEnabled && body && isNewerClear(known, mark)) {
      lastSaved[which] = null;
      schedule();
    }
  }

  // A clear made elsewhere: what this view restored from before it leaves the screen. A view
  // that is already running saves only activity from now on, as the clearing view does; a view
  // still starting drops only what is older than the clear.
  function adoptClear(mark) {
    known = mark;
    since = Math.max(since, mark.at, announced ? now() : 0);
    if (restored.events + restored.readings + restored.snapshots > 0) {
      restored.events = restored.readings = restored.snapshots = 0;
      store.forgetRestored();
    }
    if (announced) {
      store.setPersist({ restoredFrom: null });
      store.log("persist", "Saved data was cleared in another view. Only activity from now on is saved.", { level: "info" });
    }
  }

  function announce() {
    if (announced) return;
    announced = true;
    const parts = [];
    if (restored.events) parts.push(`${restored.events} event${restored.events === 1 ? "" : "s"}`);
    if (restored.readings) parts.push(`${restored.readings} source reading${restored.readings === 1 ? "" : "s"}`);
    if (restored.snapshots) parts.push(`${restored.snapshots} agent snapshot${restored.snapshots === 1 ? "" : "s"}`);
    store.log("persist", parts.length
      ? `Saved state restored: ${parts.join(", ")}. Saved items are labelled and are not reads from this visit.`
      : "Saved state on: nothing was saved before, so this visit starts empty and will be kept.", { level: "ok" });
  }

  function onSubError(which, err) {
    if (stopped || definitive[which]) return;
    unavailable(`the saved state could not be read (${err?.code ?? "unavailable"})`);
  }

  function schedule(delay = debounceMs) {
    if (!writesEnabled || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = 0; saveNow(); }, delay);
  }

  function saveNow() {
    if (!writesEnabled || stopped) return Promise.resolve();
    const local = savedFromState(store.getState(), { since, clear: known });
    return Promise.all([write("main", local.main), write("feed", local.feed)]);
  }

  function write(which, localBody) {
    if (inflight[which]) { again[which] = true; return inflight[which]; }
    const merged = which === "main" ? mergeMain(remote.main, localBody) : mergeFeed(remote.feed, localBody);
    const key = JSON.stringify(merged);
    const remoteKey = JSON.stringify(which === "main" ? mergeMain(remote.main, null) : mergeFeed(remote.feed, null));
    if (key === lastSaved[which] || key === remoteKey) return Promise.resolve();
    if (!remote[which] && (which === "main" ? isEmptyMain(merged) : isEmptyFeed(merged))) return Promise.resolve();
    const body = fitToSize({ ...merged, saved_at: new Date(now()).toISOString(), writer: session }, which === "main" ? "events" : "entries");
    inflight[which] = (async () => {
      try {
        await docs[which].set(body);
        lastSaved[which] = key;
        remote[which] = body;
        retried[which] = false;
        store.setPersist({ status: "ready", detail: null, savedAt: now() });
      } catch (err) {
        onWriteError(which, err);
      } finally {
        inflight[which] = null;
        if (again[which]) { again[which] = false; schedule(); }
      }
    })();
    return inflight[which];
  }

  function onWriteError(which, err) {
    const code = typeof err?.code === "string" ? err.code : "unavailable";
    if (code === "unavailable" && !retried[which]) {
      retried[which] = true;
      schedule(500 + Math.random() * 1500);
      return;
    }
    if (code === "resource_exhausted" || code === "unavailable") {
      store.setPersist({ status: "ready", detail: `saving is delayed (${code}); trying again in 30 s` });
      schedule(30_000);
      return;
    }
    const [status, detail] = WRITE_STOPS[code] ?? ["error", `saving failed (${code})`];
    writesEnabled = false;
    blocked = true;
    store.setPersist({ status, detail });
    store.log("persist", `Saving stopped: ${detail}. What is on screen stays, but new activity is not kept.`, { level: "bad" });
  }

  // Cheap check of the fields that are saved, so hovering or a clock tick schedules nothing.
  const fingerprint = (st) => [st.events.length, st.events.at(-1)?.uid ?? "",
    ...SOURCE_KINDS.map((k) => st.sources[k]?.last_good?.as_of ?? ""), st.history.length, st.history.at(-1)?.at ?? ""].join("|");
  let lastPrint = fingerprint(store.getState());
  const unsubStore = store.subscribe((st) => {
    const print = fingerprint(st);
    if (print === lastPrint) return;
    lastPrint = print;
    if (writesEnabled && !timer) schedule();
  });

  (async () => {
    const use = claude?.use;
    if (typeof use !== "function") return unavailable("this view has no claude.ai runtime");
    let user = null;
    let db = null;
    try {
      [user, db] = await Promise.all([use("user"), use("db")]);
    } catch {
      return unavailable("the runtime did not answer");
    }
    if (stopped) return;
    if (!db) return unavailable("storage is not available in this view (signed out, or not granted)");
    let uid = null;
    try {
      uid = user ? await user.id() : null;
    } catch {
      uid = null;
    }
    if (stopped) return;
    if (!uid) return unavailable("there is no signed-in identity, so there is no private space to save to");
    try {
      docs.main = db.doc(`data/users/${uid}/${DOC_MAIN}`);
      docs.feed = db.doc(`data/users/${uid}/${DOC_FEED}`);
      for (const which of ["main", "feed"]) {
        unsubs.push(docs[which].onSnapshot((snap) => onSnap(which, snap), (err) => onSubError(which, err)));
      }
    } catch (err) {
      return unavailable(`the storage path was refused (${err?.message ?? err})`);
    }
  })().catch((err) => unavailable(`saving could not start (${err?.message ?? err})`));

  return {
    // Save now if a save is waiting (the page is being hidden or closed).
    flush() {
      if (!timer) return Promise.resolve();
      clearTimeout(timer);
      timer = 0;
      return saveNow();
    },
    // Replace what is saved with empty documents that carry a clear marker, and take restored
    // items off the screen. Other views see the marker and stop saving what came before it.
    // New activity after this moment is saved again. Refused until the saved state has loaded,
    // because the marker's generation must follow the newest one in the store, and refused for
    // data from a newer version of this page, which is never overwritten.
    async clear() {
      if (docs.main && docs.feed && (newer || !(definitive.main && definitive.feed))) {
        const why = newer ? "it comes from a newer version of this page" : "the saved state has not loaded yet";
        store.log("persist", `Saved data was not cleared: ${why}. Browser view settings were cleared.`, { level: "warn" });
        return false;
      }
      const wasOn = writesEnabled;
      writesEnabled = false;
      clearTimeout(timer);
      timer = 0;
      await Promise.allSettled([inflight.main, inflight.feed]);
      const at = now();
      const mark = { gen: (known?.gen ?? 0) + 1, at };
      let failure = null;
      if (docs.main && docs.feed) {
        const stamp = { saved_at: new Date(at).toISOString(), writer: session };
        const bodies = {
          main: { schema: SCHEMA, clear: mark, ...stamp, sources: {}, events: [] },
          feed: { schema: SCHEMA, clear: mark, ...stamp, entries: [] },
        };
        try {
          for (const which of ["main", "feed"]) {
            await docs[which].set(bodies[which]);
            remote[which] = bodies[which];
          }
        } catch (err) {
          failure = typeof err?.code === "string" ? err.code : "unavailable";
        }
      }
      known = mark;
      since = Math.max(since, at);
      lastSaved.main = lastSaved.feed = null;
      restored.events = restored.readings = restored.snapshots = 0;
      store.forgetRestored();
      if (failure) {
        store.log("persist", `Clearing saved data failed (${failure}). Try again later.`, { level: "bad" });
        store.setPersist({ status: "error", detail: `clearing failed (${failure})` });
      } else {
        store.log("persist", docs.main ? "Saved data cleared. Only activity from now on is saved." : "Browser view settings cleared. Nothing else was saved.", { level: "ok" });
        store.setPersist({ status: wasOn ? "ready" : store.getState().persist.status, savedAt: null, restoredFrom: null, detail: null });
      }
      writesEnabled = wasOn && !failure;
      return !failure;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(waitTimer);
      unsubStore();
      for (const u of unsubs) { try { u(); } catch { /* already stopped */ } }
    },
  };
}
