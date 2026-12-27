export class EntityStore {
constructor({ schedule = (fn) => (globalThis.requestAnimationFrame ?? ((f) => setTimeout(f, 16)))(fn) } = {}) {
this.map = new Map();
this.byId = new Map();
this.any = new Set();
this.pending = new Set();
this.scheduled = false;
this.schedule = schedule;
}
get(id) { return this.map.get(id) ?? null; }
values() { return [...this.map.values()]; }
get size() { return this.map.size; }
put(env, { origin, receivedAt }) {
const prev = this.map.get(env.id);
if (prev && prev.origin === origin && prev.env.seq >= env.seq) return false;
this.map.set(env.id, { env, origin, receivedAt });
this.mark(env.id);
return true;
}
replaceOrigin(origin, envs, receivedAt) {
const keep = new Set(envs.map((e) => e.id));
for (const [id, rec] of this.map) if (rec.origin === origin && !keep.has(id)) { this.map.delete(id); this.mark(id); }
for (const e of envs) { this.map.set(e.id, { env: e, origin, receivedAt }); this.mark(e.id); }
}
subscribe(id, fn) {
if (!this.byId.has(id)) this.byId.set(id, new Set());
this.byId.get(id).add(fn);
return () => this.byId.get(id)?.delete(fn);
}
subscribeAll(fn) { this.any.add(fn); return () => this.any.delete(fn); }
mark(id) {
this.pending.add(id);
if (this.scheduled) return;
this.scheduled = true;
this.schedule(() => this.flush());
}
flush() {
this.scheduled = false;
const ids = [...this.pending];
this.pending.clear();
for (const id of ids) for (const fn of this.byId.get(id) ?? []) fn(this.map.get(id) ?? null);
if (ids.length) for (const fn of this.any) fn(ids);
}
}
