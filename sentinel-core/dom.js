// Sentinel Core · DOM, storage and file helpers.
// h() is the only element factory in the UI. It sets text with textContent and
// never parses HTML, so dataset strings cannot become markup or script.

export function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else if (key === 'href') {
        // only http(s), relative and fragment URLs are ever assigned
        const v = String(value);
        if (/^(https?:\/\/|#|\.?\/?[\w-])/i.test(v) && !/^\s*(javascript|data|vbscript):/i.test(v)) el.setAttribute('href', v);
      } else el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function fmt(value, digits = 3) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (typeof value !== 'number') return String(value);
  if (Number.isInteger(value)) return value.toLocaleString('en-CA');
  if (Math.abs(value) < 0.001 && value !== 0) return value.toExponential(2);
  return value.toFixed(digits);
}

export function pct(value, digits = 1) {
  return value === null || value === undefined ? '—' : `${(value * 100).toFixed(digits)}%`;
}

export function shortLabel(entity) {
  if (!entity) return '';
  const l = entity.label || entity.id;
  if (entity.type === 'page') return l.replace(/\.html?$/i, '');
  return l.length > 42 ? `${l.slice(0, 40)}…` : l;
}

export function relativeTime(iso, nowMs = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'unknown';
  const s = Math.round((nowMs - t) / 1000);
  if (s < 0) return 'in the future (clock skew?)';
  if (s < 90) return `${s} s ago`;
  const m = Math.round(s / 60); if (m < 90) return `${m} min ago`;
  const hr = Math.round(m / 60); if (hr < 36) return `${hr} h ago`;
  return `${Math.round(hr / 24)} days ago`;
}

export function utc(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '—';
  return new Date(t).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC');
}

// ── storage (per-viewer conveniences only; never an audit trail) ───────────

export const store = {
  get(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw === null ? fallback : JSON.parse(raw); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
  },
};

// ── files ───────────────────────────────────────────────────────────────────

export function download(filename, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  // object URLs are blob: — set directly, h() only allows http(s)/relative
  a.href = url;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** CSV cell with formula-injection protection (cells starting = + - @ tab CR are prefixed). */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = Array.isArray(value) ? value.join(';') : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCSV(header, rows) {
  return [header.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n') + '\r\n';
}

export function stamp() {
  return new Date().toISOString().replace(/[:]/g, '').replace(/\.\d+Z$/, 'Z');
}
