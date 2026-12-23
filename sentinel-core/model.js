// Sentinel Core · graph data model, validation and sanitisation.
//
// Every dataset, bundled or imported, passes through validateGraph() before
// anything renders it. Text is normalised to plain strings with control and
// bidirectional-override characters removed; nothing here produces HTML, and
// the UI renders every string with textContent. Imported files are labelled
// as such and their provenance is reported as unverified.

export const SCHEMA = 'clearglass.sentinel-core.graph';
export const SCHEMA_VERSION = 1;

export const LIMITS = Object.freeze({
  maxBytes: 20 * 1024 * 1024,
  maxEntities: 20000,
  maxRelationships: 100000,
  maxSnapshots: 500,
  maxEvidence: 50,
  maxText: 300,
  maxId: 300,
  maxAttrs: 40,
});

export const STATUSES = Object.freeze(['observed', 'inferred', 'analyst', 'simulated']);
export const DATASET_KINDS = Object.freeze(['observed', 'imported', 'simulated', 'mixed']);
const TYPE_RE = /^[a-z][a-z0-9_]{0,39}$/;
// C0/C1 controls (except tab/newline), bidi overrides and isolates, BOM.
const UNSAFE_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩﻿]/g;

export function sanitizeText(value, max = LIMITS.maxText) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return null;
  let text = String(value).replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim();
  if (text.length > max) text = text.slice(0, max - 1) + '…';
  return text;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanAttrs(attrs, warn, where) {
  if (attrs === undefined || attrs === null) return {};
  if (!isPlainObject(attrs)) { warn(`${where}: attrs is not an object; dropped`); return {}; }
  const out = {};
  let n = 0;
  for (const [rawKey, value] of Object.entries(attrs)) {
    if (n >= LIMITS.maxAttrs) { warn(`${where}: more than ${LIMITS.maxAttrs} attributes; extra dropped`); break; }
    const key = sanitizeText(rawKey, 60);
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (value === null || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number') out[key] = Number.isFinite(value) ? value : null;
    else if (typeof value === 'string') out[key] = sanitizeText(value);
    else if (Array.isArray(value) && value.every((x) => typeof x === 'number' && Number.isFinite(x))) out[key] = value.slice(0, LIMITS.maxEvidence);
    else { warn(`${where}: attribute "${key}" has an unsupported value type; dropped`); continue; }
    n += 1;
  }
  return out;
}

function cleanSeen(seen, snapshotCount, warn, where) {
  if (!Array.isArray(seen) || seen.length === 0) {
    warn(`${where}: no "seen" snapshots; assumed present in the latest snapshot only`);
    return [snapshotCount - 1];
  }
  const out = [...new Set(seen.filter((i) => Number.isInteger(i) && i >= 0 && i < snapshotCount))].sort((a, b) => a - b);
  if (out.length !== seen.length) warn(`${where}: ${seen.length - out.length} invalid or duplicate snapshot index(es) dropped`);
  if (out.length === 0) return [snapshotCount - 1];
  return out;
}

function cleanEvidence(list, warn, where) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { warn(`${where}: evidence is not a list; dropped`); return []; }
  if (list.length > LIMITS.maxEvidence) warn(`${where}: ${list.length - LIMITS.maxEvidence} evidence item(s) beyond the limit dropped`);
  const out = [];
  for (const item of list.slice(0, LIMITS.maxEvidence)) {
    if (!isPlainObject(item)) continue;
    const ev = {
      id: sanitizeText(item.id, 80),
      line: Number.isInteger(item.line) && item.line > 0 ? item.line : null,
      context: sanitizeText(item.context, 40),
      href: sanitizeText(item.href),
      excerpt: sanitizeText(item.excerpt),
      url: sanitizeText(item.url),
    };
    for (const flag of ['integrity', 'insecure_scheme', 'target_blank']) {
      if (typeof item[flag] === 'boolean') ev[flag] = item[flag];
    }
    if (typeof item.rel === 'string') ev.rel = sanitizeText(item.rel, 60);
    if (typeof item.case_insensitive_match === 'string') ev.case_insensitive_match = sanitizeText(item.case_insensitive_match);
    out.push(ev);
  }
  return out;
}

/**
 * Validate and normalise a parsed dataset.
 * @param {unknown} doc parsed JSON
 * @param {{origin?: 'bundled'|'imported', byteLength?: number}} opts
 * @returns {{graph: object|null, errors: string[], warnings: string[]}}
 */
export function validateGraph(doc, opts = {}) {
  const origin = opts.origin === 'imported' ? 'imported' : 'bundled';
  const errors = [];
  const warnings = [];
  let warned = 0;
  const warn = (msg) => { warned += 1; if (warnings.length < 200) warnings.push(msg); };
  const fail = (msg) => ({ graph: null, errors: [...errors, msg], warnings });

  if (opts.byteLength && opts.byteLength > LIMITS.maxBytes) return fail(`File is ${(opts.byteLength / 1048576).toFixed(1)} MiB; the limit is ${LIMITS.maxBytes / 1048576} MiB.`);
  if (!isPlainObject(doc)) return fail('Not a JSON object.');
  if (doc.schema !== SCHEMA) return fail(`Unknown schema "${sanitizeText(doc.schema, 80)}"; expected "${SCHEMA}".`);
  if (doc.schema_version !== SCHEMA_VERSION) return fail(`Unsupported schema_version ${sanitizeText(doc.schema_version, 20)}; this build reads version ${SCHEMA_VERSION}.`);
  if (!isPlainObject(doc.dataset)) return fail('Missing "dataset" object.');
  if (!Array.isArray(doc.entities)) return fail('Missing "entities" list.');
  if (!Array.isArray(doc.relationships)) return fail('Missing "relationships" list.');
  if (doc.entities.length > LIMITS.maxEntities) return fail(`${doc.entities.length} entities exceed the limit of ${LIMITS.maxEntities}.`);
  if (doc.relationships.length > LIMITS.maxRelationships) return fail(`${doc.relationships.length} relationships exceed the limit of ${LIMITS.maxRelationships}.`);

  // snapshots
  let snapshots = Array.isArray(doc.snapshots) ? doc.snapshots : [];
  if (snapshots.length > LIMITS.maxSnapshots) return fail(`${snapshots.length} snapshots exceed the limit of ${LIMITS.maxSnapshots}.`);
  snapshots = snapshots.filter(isPlainObject).map((s, i) => ({
    index: i,
    id: sanitizeText(s.id, 60) || `s${i}`,
    commit: sanitizeText(s.commit, 64),
    date: sanitizeText(s.date, 40),
    label: sanitizeText(s.label, 120) || `Snapshot ${i}`,
    pages: Number.isInteger(s.pages) ? s.pages : null,
    working_tree: s.working_tree === true,
  }));
  if (snapshots.length === 0) {
    warn('No snapshots; created a single undated snapshot. Time analysis is unavailable.');
    snapshots = [{ index: 0, id: 'single', commit: null, date: null, label: 'Single snapshot (undated)', pages: null, working_tree: false }];
  }
  const sc = snapshots.length;

  const ds = doc.dataset;
  const declaredKind = DATASET_KINDS.includes(ds.kind) ? ds.kind : 'imported';
  const dataset = {
    id: sanitizeText(ds.id, 80) || 'dataset',
    title: sanitizeText(ds.title, 120) || 'Untitled dataset',
    kind: origin === 'imported' && declaredKind === 'observed' ? 'imported' : declaredKind,
    declaredKind,
    origin,
    description: sanitizeText(ds.description, 400),
    generated_at: sanitizeText(ds.generated_at, 40),
    method: sanitizeText(ds.method, 400),
    generator: isPlainObject(ds.generator) ? { name: sanitizeText(ds.generator.name, 120), version: sanitizeText(ds.generator.version, 40) } : null,
    source: isPlainObject(ds.source) ? {
      repository: sanitizeText(ds.source.repository, 120),
      commit: sanitizeText(ds.source.commit, 64),
      working_tree_dirty: ds.source.working_tree_dirty === true,
      // Source links are only built for bundled data, from a fixed template.
      blob_url_template: origin === 'bundled' && typeof ds.source.blob_url_template === 'string'
        && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\/\{commit\}\/\{path\}#L\{line\}$/.test(ds.source.blob_url_template)
        ? ds.source.blob_url_template : null,
    } : null,
    graph_model: isPlainObject(ds.graph_model) ? cleanAttrs(ds.graph_model, warn, 'dataset.graph_model') : {},
    limitations: Array.isArray(ds.limitations) ? ds.limitations.slice(0, 20).map((x) => sanitizeText(x, 400)).filter(Boolean) : [],
    privacy: isPlainObject(ds.privacy) ? cleanAttrs(ds.privacy, warn, 'dataset.privacy') : {},
  };
  if (origin === 'imported') dataset.limitations.unshift('Imported file: provenance, extraction method and evidence were supplied by the file and have not been verified by this application.');

  // entities
  const entities = [];
  const index = new Map();
  let dupEntities = 0;
  for (let i = 0; i < doc.entities.length; i += 1) {
    const raw = doc.entities[i];
    const where = `entities[${i}]`;
    if (!isPlainObject(raw)) { warn(`${where}: not an object; skipped`); continue; }
    const id = typeof raw.id === 'string' ? sanitizeText(raw.id, LIMITS.maxId) : null;
    if (!id) { warn(`${where}: missing id; skipped`); continue; }
    if (index.has(id)) { dupEntities += 1; warn(`${where}: duplicate id "${id}"; kept the first`); continue; }
    const type = typeof raw.type === 'string' && TYPE_RE.test(raw.type) ? raw.type : null;
    if (!type) { warn(`${where}: invalid type; skipped`); continue; }
    let status = raw.status;
    if (!STATUSES.includes(status)) { warn(`${where}: status "${sanitizeText(status, 30)}" unknown; marked unspecified`); status = 'unspecified'; }
    const ent = {
      idx: entities.length, id, type, status,
      label: sanitizeText(raw.label) || id,
      attrs: cleanAttrs(raw.attrs, warn, where),
      seen: cleanSeen(raw.seen, sc, warn, where),
    };
    index.set(id, ent.idx);
    entities.push(ent);
  }

  // relationships
  const relationships = [];
  const relIds = new Set();
  let dupRels = 0; let dangling = 0;
  for (let i = 0; i < doc.relationships.length; i += 1) {
    const raw = doc.relationships[i];
    const where = `relationships[${i}]`;
    if (!isPlainObject(raw)) { warn(`${where}: not an object; skipped`); continue; }
    const id = typeof raw.id === 'string' ? sanitizeText(raw.id, LIMITS.maxId) : null;
    if (!id) { warn(`${where}: missing id; skipped`); continue; }
    if (relIds.has(id)) { dupRels += 1; warn(`${where}: duplicate id "${id}"; kept the first`); continue; }
    const s = index.get(typeof raw.source === 'string' ? sanitizeText(raw.source, LIMITS.maxId) : '');
    const t = index.get(typeof raw.target === 'string' ? sanitizeText(raw.target, LIMITS.maxId) : '');
    if (s === undefined || t === undefined) { dangling += 1; warn(`${where}: source or target is not a known entity; skipped`); continue; }
    const type = typeof raw.type === 'string' && TYPE_RE.test(raw.type) ? raw.type : null;
    if (!type) { warn(`${where}: invalid type; skipped`); continue; }
    let status = raw.status;
    if (!STATUSES.includes(status)) { status = 'unspecified'; warn(`${where}: status unknown; marked unspecified`); }
    const weight = typeof raw.weight === 'number' && Number.isFinite(raw.weight) && raw.weight >= 0 ? raw.weight : 1;
    const evidence = cleanEvidence(raw.evidence, warn, where);
    const contexts = [...new Set(evidence.map((e) => e.context).filter(Boolean))].sort();
    relIds.add(id);
    relationships.push({
      idx: relationships.length, id, type, status, s, t, weight,
      source: entities[s].id, target: entities[t].id,
      seen: cleanSeen(raw.seen, sc, warn, where),
      evidence,
      evidence_total: Number.isInteger(raw.evidence_total) && raw.evidence_total >= evidence.length ? raw.evidence_total : evidence.length,
      evidence_snapshot: Number.isInteger(raw.evidence_snapshot) && raw.evidence_snapshot >= 0 && raw.evidence_snapshot < sc ? raw.evidence_snapshot : sc - 1,
      contexts,
      selfLoop: s === t,
    });
  }
  if (warned > warnings.length) warnings.push(`…and ${warned - warnings.length} more warning(s).`);

  const count = (arr, key) => arr.reduce((m, x) => m.set(x[key], (m.get(x[key]) || 0) + 1), new Map());
  const graph = {
    schema: SCHEMA, schema_version: SCHEMA_VERSION, dataset, snapshots, entities, relationships,
    index, relIndex: new Map(relationships.map((r) => [r.id, r.idx])),
    entityTypes: count(entities, 'type'), relationshipTypes: count(relationships, 'type'),
    stats: { duplicateEntities: dupEntities, duplicateRelationships: dupRels, danglingRelationships: dangling, warnings: warned },
  };
  return { graph, errors, warnings };
}

/** Serialise a validated graph back to the interchange schema (used for export). */
export function toInterchange(graph, { entityFilter = null, relationshipFilter = null, extras = {} } = {}) {
  const keepE = entityFilter ? graph.entities.filter(entityFilter) : graph.entities;
  const keepIds = new Set(keepE.map((e) => e.id));
  const keepR = graph.relationships.filter((r) => keepIds.has(r.source) && keepIds.has(r.target) && (!relationshipFilter || relationshipFilter(r)));
  return {
    schema: SCHEMA,
    schema_version: SCHEMA_VERSION,
    dataset: { ...graph.dataset, ...extras.dataset },
    snapshots: graph.snapshots,
    entities: keepE.map((e) => ({ id: e.id, type: e.type, label: e.label, status: e.status, attrs: e.attrs, seen: e.seen })),
    relationships: keepR.map((r) => ({
      id: r.id, source: r.source, target: r.target, type: r.type, status: r.status, weight: r.weight,
      seen: r.seen, evidence_snapshot: r.evidence_snapshot, evidence_total: r.evidence_total, evidence: r.evidence,
    })),
    ...extras.top,
  };
}

/** Build a source link for bundled data only; imported data never yields a URL. */
export function sourceUrl(graph, path, line) {
  const tpl = graph.dataset.source && graph.dataset.source.blob_url_template;
  const commit = graph.dataset.source && graph.dataset.source.commit;
  if (!tpl || !commit || !path || !/^[\w./ @()+,'&-]+$/.test(path) || path.includes('..')) return null;
  return tpl.replace('{commit}', encodeURIComponent(commit)).replace('{path}', path.split('/').map(encodeURIComponent).join('/')).replace('{line}', String(line || 1));
}

/** Commit-specific variant: evidence lives at the commit of its evidence snapshot. */
export function evidenceUrl(graph, rel, ev) {
  const tpl = graph.dataset.source && graph.dataset.source.blob_url_template;
  const snap = graph.snapshots[rel.evidence_snapshot];
  const path = graph.entities[rel.s].label;
  if (!tpl || !snap || !snap.commit || !/^[0-9a-f]{7,64}$/.test(snap.commit)) return null;
  if (!path || !/^[\w./ @()+,'&-]+$/.test(path) || path.includes('..')) return null;
  return tpl.replace('{commit}', snap.commit).replace('{path}', path.split('/').map(encodeURIComponent).join('/')).replace('{line}', String(ev.line || 1));
}
