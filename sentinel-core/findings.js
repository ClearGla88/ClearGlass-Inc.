// Sentinel Core · explainable findings.
//
// Each finding comes from one named rule below. A rule states its method,
// its severity and why, how certain the detection is, what remains uncertain,
// and how a person verifies it. Findings cite the records that triggered them.
//
// Categories are kept apart on purpose:
//   data_quality      broken references and structural gaps in the site content
//   security_hygiene  static-markup checks only. This is NOT intrusion detection:
//                     there is no runtime, network or log telemetry in this dataset.
//   graph_structure   properties of the link graph. Centrality and cut points
//                     describe link topology, not importance, risk or intent.

import { compileView, buildCSR, undirected, cutStructure, weakComponents, degrees, robustZ, presentIn, PARAMS } from './analytics.js';

export const CATEGORIES = Object.freeze({
  data_quality: { label: 'Data quality', note: 'Broken references and structural gaps in the site content.' },
  security_hygiene: { label: 'Security hygiene (static markup)', note: 'Checks on committed HTML only. No runtime, network or log telemetry exists in this dataset, so nothing here detects intrusions or attacks.' },
  graph_structure: { label: 'Graph structure', note: 'Link-topology properties. They describe how pages connect, not importance, risk or intent.' },
});

export const SEVERITY_ORDER = Object.freeze(['high', 'medium', 'low', 'info']);

const PAGE_LINKS = 'page entities and links_to relationships present in the snapshot; self-links excluded';

export const RULES = Object.freeze({
  'DQ-001': {
    category: 'data_quality', title: 'Broken internal link', severity: 'medium',
    severityRationale: 'A visitor who follows the link gets a 404 from GitHub Pages.',
    method: 'links_to relationship whose target resolves to no file in the snapshot. Resolution tries the exact path, then .html, then /index.html.',
    detection: 'Certain for the parsed markup at this snapshot.',
    uncertainty: 'A redirect or host rule outside this repository could still serve the path. Links created by scripts at runtime are not checked.',
    verification: 'Open the cited line, confirm the href, and check whether the target was renamed, moved, or never committed.',
  },
  'DQ-002': {
    category: 'data_quality', title: 'Link differs from an existing file only by letter case', severity: 'medium',
    severityRationale: 'GitHub Pages paths are case-sensitive, so the link returns 404 although a similarly named file exists.',
    method: 'Target path has no exact match but matches an existing file case-insensitively.',
    detection: 'Certain for the parsed markup at this snapshot.',
    uncertainty: 'Case-insensitive local servers (macOS, Windows) hide this problem during local testing.',
    verification: 'Compare the href with the file name shown, then correct the case in the href.',
  },
  'DQ-003': {
    category: 'data_quality', title: 'Page loads a script or stylesheet that is not in the repository', severity: 'medium',
    severityRationale: 'The browser request fails, so styling or behaviour that depends on the file is missing.',
    method: 'loads_script or loads_stylesheet relationship whose local target resolves to no file.',
    detection: 'Certain for the parsed markup at this snapshot.',
    uncertainty: 'The file may be produced by a build or deploy step that is not in this repository.',
    verification: 'Load the page with the browser network panel open and confirm the request returns 404.',
  },
  'DQ-004': {
    category: 'data_quality', title: 'Page has no inbound links', severity: 'low',
    severityRationale: 'Visitors can reach the page only by typing the URL, from search engines, or from external sites.',
    method: 'No links_to, embeds or script_references relationship from any other entity targets the page in the snapshot.',
    detection: 'Certain for static markup and script string literals.',
    uncertainty: 'Navigation created at runtime from data or computed strings is invisible to this check. The page may be intentionally unlinked.',
    verification: 'Search the site navigation menus in a browser for the page; decide whether it should be linked or retired.',
  },
  'DQ-005': {
    category: 'data_quality', title: 'Page not reachable from the homepage', severity: 'low',
    severityRationale: 'The page has inbound links, but no chain of links starts at the homepage.',
    method: 'Breadth-first search from page:index.html over links_to and embeds, and through local scripts the reached pages load (script_references, inferred).',
    detection: 'Certain for the relationships in this dataset.',
    uncertainty: 'Runtime-generated navigation may connect the page. Script references are string literals, not confirmed rendered links.',
    verification: 'Starting at the homepage in a browser, try to navigate to the page; add a link from its topic hub if it should be reachable.',
  },
  'DQ-006': {
    category: 'data_quality', title: 'Canonical URL points to a different page', severity: 'low',
    severityRationale: 'Search engines may index the canonical target instead of this page.',
    method: '<link rel="canonical"> resolves to a site path other than the page’s own path ("/" is equivalent to index.html).',
    detection: 'Certain for the parsed markup at this snapshot.',
    uncertainty: 'The mismatch may be deliberate (a duplicate page consolidating onto another).',
    verification: 'Read the cited canonical tag and decide whether this page should declare itself canonical.',
  },
  'SEC-001': {
    category: 'security_hygiene', title: 'Third-party script loaded without Subresource Integrity', severity: 'medium',
    severityRationale: 'If the third-party host or its CDN is compromised, modified code runs with this site’s origin. SRI makes the browser reject altered files.',
    method: 'loads_script relationship to an external host where the cited <script> tag has no integrity attribute.',
    detection: 'Certain for the cited tags. Only the evidence items retained in the dataset are checked (see counts).',
    uncertainty: 'Static check only. It says nothing about whether the host has been or will be compromised. Some endpoints serve changing content and cannot use SRI.',
    verification: 'Pin the script to an exact version and add integrity and crossorigin attributes, or self-host it.',
  },
  'SEC-002': {
    category: 'security_hygiene', title: 'Third-party stylesheet loaded without Subresource Integrity', severity: 'low',
    severityRationale: 'A modified stylesheet can alter page appearance or exfiltrate limited data through CSS selectors; lower impact than script.',
    method: 'loads_stylesheet relationship to an external host where the cited <link> tag has no integrity attribute.',
    detection: 'Certain for the cited tags.',
    uncertainty: 'Font services (e.g. Google Fonts) return browser-specific CSS and cannot use SRI; such cases are expected and may be accepted.',
    verification: 'For static versioned files, add integrity; for dynamic font CSS, record the accepted risk.',
  },
  'SEC-003': {
    category: 'security_hygiene', title: 'Resource requested over unencrypted HTTP', severity: 'medium',
    severityRationale: 'Browsers block mixed active content on HTTPS pages, so the resource fails to load; where allowed, it can be modified in transit.',
    method: 'loads_script, loads_stylesheet or embeds evidence whose URL scheme is http.',
    detection: 'Certain for the cited tags.',
    uncertainty: 'None about the markup; actual browser behaviour depends on the resource type.',
    verification: 'Change the URL to https and confirm the host serves it.',
  },
  'SEC-004': {
    category: 'security_hygiene', title: 'javascript: URL used as a link target', severity: 'low',
    severityRationale: 'javascript: URLs are blocked by strict Content Security Policies and are a common script-injection sink when built from data.',
    method: 'Anchor href with the javascript: scheme (line numbers recorded by the extractor).',
    detection: 'Certain for the parsed markup.',
    uncertainty: 'A constant javascript: URL is not itself exploitable; risk depends on how the page builds it.',
    verification: 'Replace with a <button> and an event listener.',
  },
  'SEC-005': {
    category: 'security_hygiene', title: 'target="_blank" link without rel="noopener"', severity: 'info',
    severityRationale: 'Current Chrome, Firefox and Safari imply noopener for target=_blank, so impact is limited to older browsers.',
    method: 'Anchor with target="_blank" whose rel attribute contains neither noopener nor noreferrer.',
    detection: 'Certain for the cited anchors.',
    uncertainty: 'Impact depends on the visitor’s browser version.',
    verification: 'Add rel="noopener noreferrer" for consistency.',
  },
  'STR-001': {
    category: 'graph_structure', title: 'Cut page: removing it disconnects other pages', severity: 'info',
    severityRationale: `Pages beyond it depend on a single linking page; at least ${PARAMS.articulation.minSeparated} pages are cut off from the rest of the site graph if it is removed or its links break.`,
    method: `Articulation point of the undirected projection of ${PAGE_LINKS} (Hopcroft–Tarjan). Reported when separated ≥ ${PARAMS.articulation.minSeparated}.`,
    detection: 'Exact for this graph.',
    uncertainty: 'A topology property, not a measure of the page’s importance. Runtime navigation can provide alternative routes.',
    verification: 'Decide whether the separated pages should also be linked from their topic hub.',
  },
  'STR-002': {
    category: 'graph_structure', title: 'Detached group of pages', severity: 'info',
    severityRationale: 'These pages link among themselves but have no link to or from the main site graph.',
    method: `Weakly connected component other than the largest, size ≥ 2, over ${PAGE_LINKS}.`,
    detection: 'Exact for this graph.',
    uncertainty: 'Runtime navigation may connect the group.',
    verification: 'Confirm whether the group is a deliberate standalone microsite.',
  },
  'STR-003': {
    category: 'graph_structure', title: 'Unusually many outbound page links', severity: 'info',
    severityRationale: 'A statistical outlier relative to this site’s pages. Not a defect by itself; it may indicate link-heavy hubs or pasted link blocks.',
    method: `Modified z-score of out-degree (unique linked pages) over ${PAGE_LINKS}; flagged when z > ${PARAMS.robustZ.threshold}.`,
    detection: 'Exact for this graph; the baseline is shown with the finding.',
    uncertainty: 'The threshold is a convention, not a calibrated alarm.',
    verification: 'Review the page’s links for duplicates or irrelevant targets.',
  },
});

// ── helpers ─────────────────────────────────────────────────────────────────

const SITE_HOSTS = new Set(['www.clearglassinc.com', 'clearglassinc.com']);

function evidenceItems(graph, rel, filterFn = null, limit = 30) {
  const out = [];
  for (const ev of rel.evidence) {
    if (filterFn && !filterFn(ev)) continue;
    out.push({
      relId: rel.id, evidenceId: ev.id, path: graph.entities[rel.s].label, line: ev.line,
      snapshot: rel.evidence_snapshot, text: ev.excerpt || ev.href || null, href: ev.href || null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

function rangeOf(lists) {
  let first = Infinity; let last = -Infinity;
  for (const seen of lists) for (const s of seen) { if (s < first) first = s; if (s > last) last = s; }
  return Number.isFinite(first) ? { basis: 'condition', first, last } : null;
}

function finding(ruleId, subject, fields) {
  const rule = RULES[ruleId];
  return {
    id: `${ruleId}:${subject}`, rule: ruleId, category: rule.category, title: rule.title,
    severity: fields.severity || rule.severity, severityRationale: rule.severityRationale,
    method: rule.method, detection: rule.detection, uncertainty: rule.uncertainty, verification: rule.verification,
    ...fields,
  };
}

function canonicalPath(raw) {
  if (!raw) return null;
  let url;
  try { url = new URL(raw, 'https://www.clearglassinc.com/'); } catch { return { invalid: true }; }
  if (!SITE_HOSTS.has(url.hostname)) return { external: url.hostname };
  let p = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  if (p === '' || p.endsWith('/')) p += 'index.html';
  return { path: p };
}

// ── main ────────────────────────────────────────────────────────────────────

export function computeFindings(graph, snapshot) {
  const S = snapshot;
  const out = [];
  const E = graph.entities;
  const relsIn = graph.relationships.filter((r) => presentIn(r.seen, S));
  const pages = E.filter((e) => e.type === 'page' && presentIn(e.seen, S));

  // DQ-001 / DQ-002 / DQ-003 — grouped per missing target
  const byTarget = new Map();
  for (const r of relsIn) {
    const tgt = E[r.t];
    if (tgt.type !== 'missing_target') continue;
    let rule;
    if (r.type === 'links_to' || r.type === 'embeds') rule = tgt.attrs.case_insensitive_match ? 'DQ-002' : 'DQ-001';
    else if (r.type === 'loads_script' || r.type === 'loads_stylesheet') rule = 'DQ-003';
    else continue;
    const key = `${rule}|${tgt.id}`;
    if (!byTarget.has(key)) byTarget.set(key, { rule, tgt, rels: [] });
    byTarget.get(key).rels.push(r);
  }
  for (const { rule, tgt, rels } of byTarget.values()) {
    const evidence = rels.flatMap((r) => evidenceItems(graph, r)).slice(0, 40);
    const occurrences = rels.reduce((s, r) => s + r.evidence_total, 0);
    const kind = tgt.attrs.expected_kind;
    const severity = rule === 'DQ-001' && kind !== 'page' ? 'low' : undefined;
    out.push(finding(rule, tgt.id, {
      severity,
      subject: tgt.label,
      summary: rule === 'DQ-002'
        ? `${rels.length} source(s) reference “${tgt.label}”; the existing file is “${tgt.attrs.case_insensitive_match}”.`
        : `${rels.length} source(s) reference “${tgt.label}” (${occurrences} occurrence${occurrences === 1 ? '' : 's'}); no such ${kind || 'file'} exists in the snapshot.`,
      entities: [tgt.id, ...rels.map((r) => r.source)],
      evidence, counts: { sources: rels.length, occurrences },
      history: rangeOf(rels.map((r) => r.seen)),
    }));
  }

  // inbound map over page-level navigation relationships
  const inbound = new Map();
  for (const r of relsIn) {
    if (r.s === r.t) continue;
    if (r.type !== 'links_to' && r.type !== 'embeds' && r.type !== 'script_references') continue;
    if (!inbound.has(r.t)) inbound.set(r.t, []);
    inbound.get(r.t).push(r);
  }
  const home = graph.index.get('page:index.html');
  const orphans = new Set();
  for (const p of pages) {
    if (p.idx === home) continue;
    if (inbound.has(p.idx)) continue;
    orphans.add(p.idx);
    out.push(finding('DQ-004', p.id, {
      subject: p.label,
      summary: `“${p.label}” has 0 inbound links, embeds or script references from other pages or scripts in this snapshot.`,
      entities: [p.id],
      evidence: [{ entityId: p.id, path: p.label, line: 1, snapshot: S, text: 'Entity record: no inbound relationship exists (absence finding).' }],
      history: { basis: 'evaluated', first: S, last: S },
    }));
  }

  // DQ-005 reachability from the homepage
  if (home !== undefined && presentIn(E[home].seen, S)) {
    const adj = new Map();
    const add = (a, b, r) => { if (!adj.has(a)) adj.set(a, []); adj.get(a).push([b, r]); };
    for (const r of relsIn) {
      if (r.s === r.t) continue;
      if (r.type === 'links_to' || r.type === 'embeds' || r.type === 'loads_script' || r.type === 'script_references') add(r.s, r.t, r);
    }
    const seen = new Set([home]); const queue = [home];
    while (queue.length) {
      const v = queue.shift();
      for (const [x] of adj.get(v) || []) if (!seen.has(x)) { seen.add(x); queue.push(x); }
    }
    for (const p of pages) {
      if (seen.has(p.idx) || orphans.has(p.idx) || p.idx === home) continue;
      const inRels = inbound.get(p.idx) || [];
      out.push(finding('DQ-005', p.id, {
        subject: p.label,
        summary: `“${p.label}” has ${inRels.length} inbound relationship(s), but none on a path that starts at the homepage.`,
        entities: [p.id, ...inRels.map((r) => r.source)],
        evidence: inRels.flatMap((r) => evidenceItems(graph, r, null, 3)).slice(0, 20),
        history: { basis: 'evaluated', first: S, last: S },
      }));
    }
  }

  // DQ-006 canonical mismatch, SEC-004 javascript: hrefs
  for (const p of pages) {
    const canon = canonicalPath(p.attrs.canonical);
    if (canon && canon.path && canon.path !== p.label) {
      out.push(finding('DQ-006', p.id, {
        subject: p.label,
        summary: `“${p.label}” declares canonical “${p.attrs.canonical}” (resolves to ${canon.path}).`,
        entities: [p.id],
        evidence: [{ entityId: p.id, path: p.label, line: p.attrs.canonical_line || 1, snapshot: graph.snapshots.length - 1, text: `canonical: ${p.attrs.canonical}` }],
        history: { basis: 'evaluated', first: S, last: S },
      }));
    }
    const jsCount = p.attrs.javascript_hrefs || 0;
    if (jsCount > 0) {
      const lines = Array.isArray(p.attrs.javascript_href_lines) ? p.attrs.javascript_href_lines : [];
      out.push(finding('SEC-004', p.id, {
        subject: p.label,
        summary: `${jsCount} anchor(s) on “${p.label}” use a javascript: URL.`,
        entities: [p.id],
        evidence: lines.map((line) => ({ entityId: p.id, path: p.label, line, snapshot: graph.snapshots.length - 1, text: 'href="javascript:…"' })),
        history: { basis: 'evaluated', first: S, last: S },
      }));
    }
  }

  // SEC-001 / SEC-002 grouped per external host; SEC-003 per relationship; SEC-005 per page
  const sri = new Map();
  const blank = new Map();
  for (const r of relsIn) {
    const tgt = E[r.t];
    if ((r.type === 'loads_script' || r.type === 'loads_stylesheet') && tgt.type === 'external_host') {
      const missing = r.evidence.filter((ev) => ev.integrity === false);
      if (missing.length) {
        const rule = r.type === 'loads_script' ? 'SEC-001' : 'SEC-002';
        const key = `${rule}|${tgt.id}`;
        if (!sri.has(key)) sri.set(key, { rule, tgt, rels: [], checked: 0, total: 0, missing: 0 });
        const g = sri.get(key);
        g.rels.push(r); g.checked += r.evidence.length; g.total += r.evidence_total; g.missing += missing.length;
      }
    }
    if (r.type === 'loads_script' || r.type === 'loads_stylesheet' || r.type === 'embeds') {
      const insecure = r.evidence.filter((ev) => ev.insecure_scheme);
      if (insecure.length) {
        out.push(finding('SEC-003', r.id, {
          subject: `${r.source} → ${tgt.label}`,
          summary: `“${E[r.s].label}” requests ${tgt.label} over http (${insecure.length} tag${insecure.length === 1 ? '' : 's'}).`,
          entities: [r.source, r.target], evidence: evidenceItems(graph, r, (ev) => ev.insecure_scheme),
          history: rangeOf([r.seen]),
        }));
      }
    }
    if (r.type === 'links_to') {
      const bad = r.evidence.filter((ev) => ev.target_blank && !/\bnoopener\b|\bnoreferrer\b/i.test(ev.rel || ''));
      if (bad.length) {
        if (!blank.has(r.s)) blank.set(r.s, []);
        blank.get(r.s).push(...evidenceItems(graph, r, (ev) => ev.target_blank && !/\bnoopener\b|\bnoreferrer\b/i.test(ev.rel || '')));
      }
    }
  }
  for (const g of sri.values()) {
    const pagesHit = new Set(g.rels.map((r) => r.source));
    out.push(finding(g.rule, g.tgt.id, {
      subject: g.tgt.label,
      summary: `${pagesHit.size} page(s) load ${g.rule === 'SEC-001' ? 'scripts' : 'stylesheets'} from ${g.tgt.label} without integrity: ${g.missing} of ${g.checked} retained tag(s) lack it (${g.total} tag(s) in total).`,
      entities: [g.tgt.id, ...pagesHit],
      evidence: g.rels.flatMap((r) => evidenceItems(graph, r, (ev) => ev.integrity === false, 2)).slice(0, 40),
      counts: { pages: pagesHit.size, tagsChecked: g.checked, tagsTotal: g.total, missingIntegrity: g.missing },
      history: rangeOf(g.rels.map((r) => r.seen)),
    }));
  }
  for (const [s, evidence] of blank) {
    out.push(finding('SEC-005', E[s].id, {
      subject: E[s].label,
      summary: `${evidence.length} target="_blank" link(s) on “${E[s].label}” lack rel="noopener".`,
      entities: [E[s].id], evidence: evidence.slice(0, 30),
      history: { basis: 'evaluated', first: S, last: S },
    }));
  }

  out.push(...structureFindings(graph, S));
  out.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.rule.localeCompare(b.rule) || a.id.localeCompare(b.id));
  return out;
}

export function structureFindings(graph, S) {
  const out = [];
  const view = compileView(graph, { from: S, to: S, entityTypes: new Set(['page']), relTypes: new Set(['links_to']) });
  const n = view.nodes.length;
  if (n < 3) return out;
  const ent = (i) => graph.entities[view.nodes[i]];
  const und = undirected(n, view.src, view.dst);
  const cut = cutStructure(und);
  for (const pt of cut.points) {
    if (pt.separated < PARAMS.articulation.minSeparated) continue;
    // nodes cut off: everything outside the largest component once pt is removed
    const keepSrc = []; const keepDst = [];
    for (let e = 0; e < view.src.length; e += 1) if (view.src[e] !== pt.node && view.dst[e] !== pt.node) { keepSrc.push(view.src[e]); keepDst.push(view.dst[e]); }
    const wc = weakComponents(n, keepSrc, keepDst);
    const before = weakComponents(n, view.src, view.dst);
    const myComp = before.membership[pt.node];
    const pieces = new Map();
    for (let i = 0; i < n; i += 1) if (i !== pt.node && before.membership[i] === myComp) pieces.set(wc.membership[i], (pieces.get(wc.membership[i]) || 0) + 1);
    const largest = [...pieces.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const separated = [];
    for (let i = 0; i < n; i += 1) if (i !== pt.node && before.membership[i] === myComp && wc.membership[i] !== largest) separated.push(ent(i).id);
    const e = ent(pt.node);
    const relIdx2 = [];
    for (let k = 0; k < view.src.length; k += 1) {
      if ((view.src[k] === pt.node && separated.includes(ent(view.dst[k]).id)) || (view.dst[k] === pt.node && separated.includes(ent(view.src[k]).id))) relIdx2.push(...view.edgeRels[k]);
    }
    out.push(finding('STR-001', e.id, {
      subject: e.label,
      summary: `Removing “${e.label}” separates ${pt.separated} page(s) from the largest remaining part of the page-link graph.`,
      entities: [e.id, ...separated],
      evidence: relIdx2.slice(0, 20).map((ri) => graph.relationships[ri]).flatMap((r) => evidenceItems(graph, r, null, 1)),
      counts: { separated: pt.separated },
      history: { basis: 'evaluated', first: S, last: S },
    }));
  }
  const wc = weakComponents(n, view.src, view.dst);
  for (let c = 1; c < wc.count; c += 1) {
    if (wc.sizes[c] < 2) continue;
    const members = []; for (let i = 0; i < n; i += 1) if (wc.membership[i] === c) members.push(i);
    const relIdx = [];
    for (let k = 0; k < view.src.length; k += 1) if (wc.membership[view.src[k]] === c) relIdx.push(...view.edgeRels[k]);
    out.push(finding('STR-002', `component-${ent(members[0]).id}`, {
      subject: `${wc.sizes[c]} pages incl. ${ent(members[0]).label}`,
      summary: `${wc.sizes[c]} pages connect only to each other (component ${c + 1} of ${wc.count}; the largest has ${wc.sizes[0]}).`,
      entities: members.map((i) => ent(i).id),
      evidence: relIdx.slice(0, 20).map((i) => graph.relationships[i]).flatMap((r) => evidenceItems(graph, r, null, 1)),
      history: { basis: 'evaluated', first: S, last: S },
    }));
  }
  const deg = degrees(view);
  const values = Array.from(deg.outDeg);
  const rz = robustZ(values);
  values.forEach((v, i) => {
    if (rz.z[i] === null || rz.z[i] <= rz.threshold) return;
    const e = ent(i);
    const csr = buildCSR(n, view.src, view.dst);
    const relIdx = [];
    for (let k = csr.outOff[i]; k < csr.outOff[i + 1]; k += 1) relIdx.push(...view.edgeRels[csr.outEdge[k]]);
    out.push(finding('STR-003', e.id, {
      subject: e.label,
      summary: `“${e.label}” links to ${v} distinct pages; modified z = ${rz.z[i].toFixed(1)} (threshold ${rz.threshold}).`,
      entities: [e.id],
      evidence: relIdx.slice(0, 12).map((ri) => graph.relationships[ri]).flatMap((r) => evidenceItems(graph, r, null, 1)),
      baseline: { metric: 'out-degree (distinct linked pages)', population: n, median: rz.median, mad: rz.mad, scale: rz.scale, method: rz.method, value: v, z: rz.z[i], threshold: rz.threshold },
      history: { basis: 'evaluated', first: S, last: S },
    }));
  });
  return out;
}
