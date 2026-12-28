// Test harness for the Agent City artifact: a static server, a fake `window.claude`
// bridge (mcp, db, user) and a Node-side document store that outlives page reloads,
// tab closes and new browser contexts.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };

function serve(root) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://x");
      const file = path.join(root, decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname));
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end("not found"); return;
      }
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store" });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() }));
  });
}

// Node-side store shared by every page and context of one test. Survives reloads.
class DocStore {
  constructor() { this.docs = new Map(); this.calls = []; this.version = 0; }
  handle(op, p, body) {
    this.calls.push({ op, path: p, at: Date.now(), size: body ? JSON.stringify(body).length : 0 });
    if (op === "get") return this.docs.has(p) ? { exists: true, data: this.docs.get(p), version: this.version } : { exists: false, version: this.version };
    if (op === "set") { this.docs.set(p, body); this.version += 1; return { ok: true }; }
    if (op === "update") {
      if (!this.docs.has(p)) return { error: "invalid_argument" };
      this.docs.set(p, { ...this.docs.get(p), ...body }); this.version += 1; return { ok: true };
    }
    if (op === "delete") { this.docs.delete(p); this.version += 1; return { ok: true }; }
    if (op === "version") return { version: this.version };
    return { error: "invalid_argument" };
  }
  writes() { return this.calls.filter((c) => c.op === "set" || c.op === "update" || c.op === "delete"); }
}

// Runs in the page before any page script. `opts` comes in as JSON.
function fakeClaude(baseOpts) {
  let opts = baseOpts;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const call = (op, p, body) => window.__dbCall(op, p, body ?? null);
  const MCP = {
    Gmail: { search_threads: () => ({ threads: [1, 2, 3, 4, 5].map((i) => ({ id: "t" + i })), resultCountEstimate: 5 }) },
    Stripe: {
      list_available_accounts_or_orgs: () => ({ accounts: [{ stripe_context: "acct_test_123", livemode: false }] }),
      stripe_api_read: () => ({ object: "balance", livemode: false, available: [{ amount: 1234, currency: "cad" }], pending: [{ amount: 500, currency: "cad" }] }),
    },
    Slack: { slack_list_unreads: () => ({ result: "Unread: C01ABCDEF23 (general), D04ZYXWVU98 (dm)" }) },
  };
  const mcp = Object.freeze({
    async callTool(server, tool) {
      await sleep(opts.mcpCallDelayMs ?? 50);
      window.__mcpCalls = (window.__mcpCalls ?? 0) + 1;
      if (opts.mcpFail?.[server]) throw new Error(opts.mcpFail[server]);
      // A reply that resolves but is flagged as a tool error, as some connector bridges send.
      if (opts.mcpErrorResult?.[server]) return { isError: true, content: [{ type: "text", text: opts.mcpErrorResult[server] }] };
      const fn = MCP[server]?.[tool];
      if (!fn) throw new Error(`no fake for ${server}.${tool}`);
      return fn();
    },
  });
  const snap = (id, r, fromCache) => Object.freeze({
    id, exists: Boolean(r.exists), data: () => (r.exists ? Object.freeze(JSON.parse(JSON.stringify(r.data))) : undefined),
    metadata: Object.freeze({ fromCache, hasPendingWrites: false }),
  });
  const reject = (code) => Promise.reject({ code, message: `fake db: ${code}` });
  function docRef(p) {
    const segs = p.split("/");
    if (segs.length % 2 !== 0 || segs.some((s) => !s || s === "." || s === "..")) throw new TypeError(`bad document path ${p} (${segs.length} segments)`);
    const id = segs.at(-1);
    return Object.freeze({
      id, path: p,
      async get() { if (opts.dbGetFail) return reject(opts.dbGetFail); return snap(id, await call("get", p), false); },
      async set(data) {
        if (!data || typeof data !== "object" || Array.isArray(data)) return reject("invalid_argument");
        if (JSON.stringify(data).length > 256 * 1024) return reject("invalid_argument");
        if (opts.dbSetFail) { await call("set-refused", p, data); return reject(opts.dbSetFail); }
        await sleep(opts.dbWriteDelayMs ?? 20);
        const r = await call("set", p, JSON.parse(JSON.stringify(data)));
        return r.error ? reject(r.error) : undefined;
      },
      async update(data) { const r = await call("update", p, data); return r.error ? reject(r.error) : undefined; },
      async delete() { if (opts.dbDeleteFail) return reject(opts.dbDeleteFail); await call("delete", p); },
      onSnapshot(next, error) {
        let live = true, last = -1, timer = 0;
        (async () => {
          if (opts.dbSubscribeError) { await sleep(30); if (live) error?.({ code: opts.dbSubscribeError, message: "fake" }); live = false; return; }
          if (opts.dbCachedFirst) { await sleep(10); if (live) next(snap(id, opts.dbCachedFirst === "empty" ? { exists: false } : await call("get", p), true)); }
          if (opts.dbNeverAnswer) return;
          await sleep(opts.dbDefinitiveDelayMs ?? 30);
          const poll = async () => {
            if (!live) return;
            const r = await call("get", p);
            if (r.version !== last) { last = r.version; if (live) next(snap(id, r, false)); }
            timer = setTimeout(poll, opts.dbPollMs ?? 400);
          };
          poll();
        })();
        return () => { live = false; clearTimeout(timer); };
      },
      collection() { throw new TypeError("fake db: collections not modelled"); },
    });
  }
  const db = Object.freeze({ doc: docRef, collection() { throw new TypeError("fake db: collections not modelled"); } });
  const user = Object.freeze({
    async id() { return opts.uidNull ? null : (opts.uid ?? "u_test_owner"); },
    async isOwner() { return true; }, async canEdit() { return true; }, async can() { return null; },
    async me() { return { id: opts.uidNull ? null : (opts.uid ?? "u_test_owner"), name: "", avatarUrl: "", color: "#888", email: null, isOwner: true, canEdit: true }; },
  });
  window.claude = Object.freeze({
    async use(name) {
      opts = { ...baseOpts, ...((await window.__ctl?.()) ?? {}) };
      await sleep(opts.useDelayMs?.[name] ?? 20);
      const caps = { mcp: opts.noMcp ? null : mcp, db: opts.noDb ? null : db, user: opts.noUser ? null : user };
      return name in caps ? caps[name] : null;
    },
  });
}

async function launch() { return chromium.launch(); }

async function newContext(browser, store, opts = {}, contextOptions = {}) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 1, ...contextOptions });
  await context.exposeBinding("__dbCall", (_src, op, p, body) => store.handle(op, p, body));
  context.ctl = {};
  await context.exposeBinding("__ctl", () => context.ctl);
  if (!opts.noClaude) await context.addInitScript(fakeClaude, opts);
  return context;
}

function watch(page) {
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  return errors;
}

module.exports = { serve, DocStore, launch, newContext, watch };
