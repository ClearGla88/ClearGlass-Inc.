// View settings remembered in this browser only: layer, filter, open panel, selected tower
// and the sky clock. They are conveniences, so they live in localStorage, which can be
// missing or refuse access. Every call here is wrapped so the city works without it.
import { ROSTER } from "./roster.js";

export const PREFS_KEY = "agent-city.view.v1";
const LAYERS = ["verdict", "freshness", "flows", "ondemand", "xray"];
const FILTERS = ["green", "red", "amber", "grey", "unknown"];
const VIEWS = ["city", "sources", "logs", "alerts", "grid"];
const SKY_MODES = ["live", "auto", "manual"];
const AGENTS = new Set(ROSTER.map((r) => r.id));

function storage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function cleanPrefs(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const sky = p.sky && typeof p.sky === "object" ? p.sky : {};
  const hour = Number(sky.hour);
  return {
    layer: LAYERS.includes(p.layer) ? p.layer : "verdict",
    filter: FILTERS.includes(p.filter) ? p.filter : null,
    view: VIEWS.includes(p.view) ? p.view : "city",
    selection: AGENTS.has(p.selection) ? p.selection : null,
    inspectorOpen: p.inspectorOpen === true && AGENTS.has(p.selection),
    sky: {
      mode: SKY_MODES.includes(sky.mode) ? sky.mode : "live",
      hour: Number.isFinite(hour) && hour >= 0 && hour <= 24 ? hour : 12,
      paused: sky.paused === true,
    },
  };
}

export function loadPrefs() {
  const s = storage();
  if (!s) return null;
  try {
    const text = s.getItem(PREFS_KEY);
    return text ? cleanPrefs(JSON.parse(text)) : null;
  } catch {
    return null;
  }
}

export function savePrefs(prefs) {
  const s = storage();
  if (!s) return false;
  try {
    s.setItem(PREFS_KEY, JSON.stringify(cleanPrefs(prefs)));
    return true;
  } catch {
    return false;
  }
}

export function clearPrefs() {
  const s = storage();
  if (!s) return false;
  try {
    s.removeItem(PREFS_KEY);
    return true;
  } catch {
    return false;
  }
}
