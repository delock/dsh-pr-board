import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../client/client.js", import.meta.url), "utf8");
const repo = "deepspeedai/deepspeed";
function harness(services = {}) {
  const toasts = [], opened = [], bound = [], created = [], timers = new Map();
  let hidden = false, seq = 0;
  const ctx = vm.createContext({
    CTX: services, cfg: { workspaces: { [repo]: "ws" } }, jumpBusy: false,
    console: { error() {} }, AbortController,
    window: { open(...args) { opened.push(args); } },
    document: { getElementById() { return { classList: { remove() { hidden = true; } } }; } },
    setTimeout(fn) { const id = ++seq; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    toast(msg) { toasts.push(msg); }, svcDiag() { return {}; },
    currentRepo() { return repo; }, shortName() { return "deepspeed"; },
    boundSession() { return null; }, workspacePathOf() { return "/review"; },
    bindSession(key, sid) { bound.push([key, sid]); },
    createReviewSession(...args) { created.push(args); ctx.jumpBusy = false; },
    pickWorkspaceFor() { throw new Error("unexpected picker"); }
  });
  for (const name of ["svc", "sessionKey", "sessionTag", "errText", "ghFallback", "workspaceFor",
    "revealSession", "finishJump", "openReviewSession", "isSessionSearchDisabled", "catalogMatch"]) {
    const match = source.match(new RegExp("^  function " + name + "\\([^]*?^  }", "m"));
    assert.ok(match, name);
    vm.runInContext(match[0], ctx);
  }
  return { ctx, toasts, opened, bound, created, timers, hidden: () => hidden };
}
const card = { repo, number: 42, url: "https://github.com/example/pull/42" };
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

test("missing session service does not silently replace a session jump with GitHub", () => {
  const h = harness(); h.ctx.openReviewSession(card);
  assert.equal(h.opened.length, 0);
  assert.match(h.toasts[0], /session service unavailable/);
  assert.equal(h.ctx.jumpBusy, false);
});
test("service lookup tries ctx.get even when the property getter throws", () => {
  const service = {};
  const services = { get: () => service };
  Object.defineProperty(services, "sessions", { get() { throw new Error("getter blocked"); } });
  assert.equal(harness(services).ctx.svc("sessions"), service);
});
test("catalog match opens the newest exact hit without needing session search", async () => {
  const revealed = [];
  const byId = {
    wrong: { title: "deepspeed#42", cwd: "/other", updatedAt: 999 },
    prefix: { title: "deepspeed#420", cwd: "/review", updatedAt: 999 },
    older: { title: "Review DeepSpeed#42", cwd: "/review", updatedAt: 10 },
    newer: { title: "Review DeepSpeed#42", cwd: "/review", updatedAt: 20 }
  };
  const h = harness({ sessions: {
    list: { getSnapshot: () => ({ byId }) },
    search() { throw new Error("catalog hit must not fall through to search"); }
  }, uiWorkspace: { openSession(sid) { revealed.push(sid); } } });
  h.ctx.openReviewSession(card); await settle();
  assert.deepEqual(revealed, ["newer"]);
  assert.equal(h.created.length, 0); assert.equal(h.opened.length, 0);
  assert.equal(h.bound[0][1], "newer"); assert.equal(h.hidden(), true);
  assert.equal(h.ctx.jumpBusy, false);
});
test("a disabled session-query index creates a review session instead of falling back to GitHub", async () => {
  const h = harness({ sessions: {
    list: { getSnapshot: () => ({ byId: {} }) },
    search: async () => ({ ok: false, error: {
      message: 'session search failed: SessionQueryError: session search is disabled: this deployment configures the session-query index with openAt "never"'
    } })
  } });
  h.ctx.openReviewSession(card); await settle();
  assert.equal(h.created.length, 1);
  assert.equal(h.opened.length, 0);
  assert.equal(h.toasts.length, 0);
  assert.equal(h.ctx.jumpBusy, false);
});
test("a host without a search face still creates a review session from an empty catalog", async () => {
  const h = harness({ sessions: { list: { getSnapshot: () => ({ byId: {} }) } } });
  h.ctx.openReviewSession(card); await settle();
  assert.equal(h.created.length, 1);
  assert.equal(h.opened.length, 0);
  assert.equal(h.ctx.jumpBusy, false);
});
test("legacy rich search results still open their existing session", async () => {
  let sid;
  const h = harness({ sessions: {
    list: { getSnapshot: () => ({ byId: {} }) },
    search: async () => ({ ok: true, value: { items: [{ sessionId: "old", title: "Review #42", cwd: "/review", updatedAt: "2026-11-20T00:00:00Z" }] } })
  }, uiWorkspace: { openSession(id) { sid = id; } } });
  h.ctx.openReviewSession(card); await settle(); assert.equal(sid, "old");
});
test("failed search reports its business error instead of creating a duplicate", async () => {
  const h = harness({ sessions: { search: async () => ({ ok: false, error: { code: "offline" } }) } });
  h.ctx.openReviewSession(card); await settle();
  assert.equal(h.created.length, 0); assert.match(h.toasts[0], /offline/);
  assert.equal(h.ctx.jumpBusy, false); assert.equal(h.hidden(), false);
});
test("navigation failure keeps the board visible and releases the click guard", () => {
  const h = harness({ sessions: {}, uiWorkspace: { openSession() { throw new Error("unknown session"); } } });
  h.ctx.boundSession = () => "bound";
  h.ctx.openReviewSession(card);
  assert.equal(h.hidden(), false); assert.equal(h.ctx.jumpBusy, false);
  assert.match(h.toasts[0], /click failed/);
});
