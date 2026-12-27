export function h(tag, attrs = {}, ...children) {
const el = document.createElement(tag);
for (const [k, v] of Object.entries(attrs ?? {})) {
if (v === null || v === undefined || v === false) continue;
if (k === "class") el.className = v;
else if (k === "dataset") Object.assign(el.dataset, v);
else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
else if (k === "text") el.textContent = v;
else if (v === true) el.setAttribute(k, "");
else el.setAttribute(k, String(v));
}
append(el, children);
return el;
}
function append(el, children) {
for (const c of children) {
if (c === null || c === undefined || c === false) continue;
if (Array.isArray(c)) append(el, c);
else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
}
}
export function replace(el, ...children) {
el.replaceChildren();
append(el, children);
}
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export function kv(rows) {
return h("dl", { class: "kv" }, rows.filter(Boolean).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}
export function timeEl(t, text) {
return h("time", { datetime: new Date(t).toISOString() }, text);
}
export function clock24(t) {
const d = new Date(t);
return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}
export function trapFocus(container) {
const onKey = (e) => {
if (e.key !== "Tab") return;
const items = $$('button, [href], input, [tabindex]:not([tabindex="-1"])', container).filter((n) => !n.disabled && n.offsetParent !== null);
if (!items.length) return;
const first = items[0], last = items.at(-1);
if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault(); }
else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
};
container.addEventListener("keydown", onKey);
return () => container.removeEventListener("keydown", onKey);
}
export async function copyText(text) {
try {
await navigator.clipboard.writeText(text);
return true;
} catch {
const ta = h("textarea", { class: "sr-only", "aria-hidden": "true" });
ta.value = text;
document.body.append(ta);
ta.select();
let ok = false;
try { ok = document.execCommand("copy"); } catch { ok = false; }
ta.remove();
return ok;
}
}
