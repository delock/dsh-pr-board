"use strict";

// Exercise the shipped client functions in isolation; no browser or dependency
// installation required. Run: node --test tests/client-refresh.test.js
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
const source = fs.readFileSync(new URL("../client/client.js", import.meta.url), "utf8");
const repo = "deepspeedai/deepspeed";
const oldTime = "2026-11-20T00:00:00.000Z";
const newTime = "2026-11-26T00:00:00.000Z";

function clientFunction(name) {
  const match = source.match(new RegExp("^  function " + name + "\\([^]*?^  }", "m"));
  assert.ok(match, "Missing client function: " + name);
  return match[0];
}

function harness(fetchImpl) {
  const nodes = Object.fromEntries(["pbo-tabs", "pbo-body", "pbo-sub", "pbo-mode", "pbw-row"].map(id => [id, {
    innerHTML: "", textContent: "", title: "", style: {}, querySelector() { return null; }
  }]));
  const timers = new Map();
  let timerId = 0;
  const cols = ["waiting_me", "waiting_author", "ready_merge", "merged", "inbox"].map(key => ({ key, name: key, color: "blue" }));
  const ctx = vm.createContext({
    cfg: { repos: [repo], user: "alice", inactiveDays: 30, sort: {}, inbox: { drafts: true, author: "", keyword: "" }, issueInbox: { author: "", keyword: "" }, stars: {} },
    data: null, busy: false, activeRepo: repo, boardMode: "pr", currentCards: {}, inboxRaw: [], issueInboxRaw: [],
    COLS: cols, ISS_COLS: cols, MINE_COLS: cols, REASONS: {}, ISS_REASONS: {}, MINE_REASONS: {},
    document: { activeElement: null, getElementById(id) { return nodes[id] || null; } },
    fetch: fetchImpl || (() => Promise.resolve({ ok: true, json: () => Promise.resolve(good()) })),
    AbortController, setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    renderRailBadge() {}, detectTransitions() {}, detectMineTransitions() {}, saveInboxSoon() {}
  });
  const names = ["api", "timeAgo", "esc", "shortName", "displayName", "repoData", "currentRepo", "keepSnapshot", "mergeSnapshots", "snapshotStatus", "statusMark", "refresh", "renderWidget", "renderBoard", "loadingHtml", "pbNum", "sizeHtml", "formatDuration", "authorHtml", "cardHtml", "starKey", "isStarred", "toggleStar", "pruneMergedStars", "inboxFilters", "inboxVisible", "countHtml", "listHtml", "filterBarHtml", "relevanceOn", "relevanceScore", "inboxOrdered", "relevanceHtml", "syncedCfg", "sortDir", "nextSortDir", "sortCompare", "priorityHtml"];
  vm.runInContext(names.map(clientFunction).join("\n"), ctx, { filename: "client-refresh.vm.js" });
  // SYNC_KEYS is a var, not a function: evaluate the real declaration so the
  // host-sync test checks the shipped list rather than a copy.
  const syncKeysDecl = source.match(/^  var SYNC_KEYS = \[.*?\];/m);
  assert.ok(syncKeysDecl, "Missing SYNC_KEYS declaration");
  vm.runInContext(syncKeysDecl[0], ctx);
  // Sort-mode label/help tables are vars too.
  vm.runInContext(source.match(/^  var SORT_LABEL = \{[^\n]*\};\n  var SORT_HELP = \{[^]*?\n  \};/m)[0], ctx);
  return { ctx, nodes, timers };
}

function snapshot(extra = {}) {
  return {
    ok: true, repo, generatedAt: oldTime,
    counts: { waiting_me: 1, waiting_author: 0, ready_merge: 0, inbox: 0, waiting_others: 0 },
    columns: { waiting_me: [{ number: 42, title: "Retained PR", author: "alice", url: "https://example.com/42", whenTs: 1 }], merged: [] },
    issueCounts: { waiting_me: 0, waiting_reporter: 0 }, issueColumns: {}, ...extra
  };
}
function good(extra = {}) {
  return { ok: true, user: "alice", generatedAt: newTime, repos: [snapshot()], mine: snapshot(), ...extra };
}
function failed(extra = {}) {
  return { ok: true, user: "alice", generatedAt: newTime, repos: [{ repo, ok: false, error: "graphql failed: Something went wrong", ...extra }], mine: { ok: false, error: "mine query failed", ...extra } };
}

// This validates the real refresh path, not a reimplementation of its merge.
test("repo and mine failures retain cards while exposing errors, stale status and actual data time", async () => {
  const { ctx, nodes } = harness(() => Promise.resolve({ ok: true, json: () => Promise.resolve(failed()) }));
  const previous = good({ generatedAt: oldTime });
  ctx.data = previous;
  await ctx.refresh(false, true);
  assert.equal(ctx.busy, false);
  assert.equal(ctx.data.repos[0].columns, previous.repos[0].columns);
  assert.equal(ctx.data.repos[0].stale, true);
  assert.equal(ctx.data.repos[0].error, "graphql failed: Something went wrong");
  assert.equal(ctx.data.repos[0].generatedAt, oldTime);
  assert.match(nodes["pbo-body"].innerHTML, /Retained PR/);
  assert.match(nodes["pbo-body"].innerHTML, /stale · update failed: graphql failed/);
  assert.match(nodes["pbo-tabs"].innerHTML, /stale/);
  assert.match(nodes["pbw-row"].innerHTML, /graphql failed/);
  assert.match(nodes["pbo-sub"].title, new RegExp(oldTime));
  assert.doesNotMatch(nodes["pbo-sub"].title, new RegExp(newTime));
  ctx.boardMode = "mine";
  ctx.renderBoard();
  assert.match(nodes["pbo-body"].innerHTML, /mine query failed/);
  assert.match(nodes["pbo-body"].innerHTML, /Retained PR/);
});

test("current loading, refreshing and progress are not overwritten by the previous snapshot", () => {
  const { ctx } = harness();
  const previous = good({ repos: [snapshot({ refreshing: false, loading: false })] });
  const next = failed({ refreshing: true, loading: true, progress: { done: 2, total: 9 } });
  const merged = ctx.mergeSnapshots(next, previous);
  assert.equal(merged.repos[0].refreshing, true);
  assert.equal(merged.repos[0].loading, true);
  assert.equal(merged.repos[0].progress.done, 2);
  assert.match(ctx.snapshotStatus(merged.repos[0]), /stale · refreshing/);
  assert.match(ctx.statusMark(merged.repos[0]), /2\/9/);
  const again = ctx.mergeSnapshots(failed(), merged);
  assert.equal(again.repos[0].refreshing, false);
  assert.equal(again.repos[0].loading, false);
  assert.equal(again.repos[0].progress, null);
});

test("whole-response and network failures render errors instead of silently returning", async () => {
  for (const network of [false, true]) {
    const { ctx, nodes } = harness(() => network ? Promise.reject(new Error("offline")) : Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: false, error: "backend unavailable" }) }));
    ctx.data = good({ generatedAt: oldTime });
    await ctx.refresh(false, true);
    assert.equal(ctx.busy, false);
    assert.equal(ctx.data.stale, true);
    assert.equal(ctx.data.repos[0].generatedAt, oldTime);
    assert.match(nodes["pbo-body"].innerHTML, /Retained PR/);
    assert.match(nodes["pbo-body"].innerHTML, network ? /offline/ : /backend unavailable/);
  }
});

test("partial warnings remain usable and visible without marking all cards stale", async () => {
  const next = good({ repos: [snapshot({ generatedAt: newTime, warning: "PR #8905 reviews unavailable" })] });
  const { ctx, nodes } = harness(() => Promise.resolve({ ok: true, json: () => Promise.resolve(next) }));
  ctx.data = ctx.mergeSnapshots(failed(), good());
  await ctx.refresh(false, true);
  assert.equal(ctx.data.repos[0].stale, undefined);
  assert.match(nodes["pbo-body"].innerHTML, /partial data: PR #8905 reviews unavailable/);
  assert.match(nodes["pbo-body"].innerHTML, /Retained PR/);
  assert.match(nodes["pbo-tabs"].innerHTML, /PR #8905/);
  assert.match(nodes["pbo-sub"].title, new RegExp(newTime));
  assert.doesNotMatch(nodes["pbo-body"].innerHTML, /stale/);
});

test("first-load errors differ from genuine loading and progress remains visible", () => {
  const { ctx, nodes } = harness();
  ctx.data = failed();
  ctx.renderBoard();
  assert.match(nodes["pbo-body"].innerHTML, /update failed.*Something went wrong/);
  assert.doesNotMatch(nodes["pbo-body"].innerHTML, /loading first snapshot/);
  ctx.data = failed({ loading: true, refreshing: true, progress: { done: 3, total: 9 } });
  ctx.renderBoard();
  assert.match(nodes["pbo-body"].innerHTML, /loading first snapshot/);
  assert.match(nodes["pbo-body"].innerHTML, /3\/9 searches/);
});

test("unknown stale data time never uses the newer envelope timestamp", () => {
  const { ctx, nodes } = harness();
  ctx.data = good({ repos: [snapshot({ stale: true, error: "offline", generatedAt: undefined })] });
  ctx.renderBoard();
  assert.match(nodes["pbo-sub"].textContent, /data time unknown/);
  assert.doesNotMatch(nodes["pbo-sub"].title, new RegExp(newTime));
});

test("repeated failures never stamp an unknown retained snapshot with a poll time", () => {
  const { ctx } = harness();
  const previous = good({ generatedAt: undefined, repos: [snapshot({ generatedAt: undefined })] });
  const first = ctx.mergeSnapshots(failed(), previous);
  assert.equal(first.repos[0].generatedAt, undefined);
  const second = ctx.mergeSnapshots(failed(), first);
  assert.equal(second.repos[0].generatedAt, undefined);
});

test("hung fetch or body decoding times out, aborts and releases busy for the next refresh", async () => {
  for (const hungBody of [false, true]) {
    let signal;
    let calls = 0;
    const { ctx, nodes, timers } = harness((url, opts) => {
      calls++;
      signal = opts.signal;
      return hungBody ? Promise.resolve({ ok: true, json: () => new Promise(() => {}) }) : new Promise(() => {});
    });
    ctx.data = good();
    const pending = ctx.refresh(false, true);
    await Promise.resolve();
    const timer = [...timers.values()].find(timer => timer.ms === 30000);
    assert.ok(timer);
    timer.fn();
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal(ctx.busy, false);
    assert.equal(timers.size, 0);
    assert.match(nodes["pbo-body"].innerHTML, /Refresh timed out after 30s/);
    ctx.fetch = () => { calls++; return Promise.resolve({ ok: true, json: () => Promise.resolve(good()) }); };
    await ctx.refresh(false, true);
    assert.equal(calls, 2);
    assert.equal(ctx.busy, false);
    assert.equal(ctx.data.repos[0].stale, undefined);
  }
});

test("HTTP and JSON errors surface and busy clears even when render throws", async () => {
  for (const response of [{ ok: false, status: 503 }, { ok: true, json() { throw new Error("bad JSON"); } }]) {
    const { ctx, nodes } = harness(() => Promise.resolve(response));
    await ctx.refresh(false, true);
    assert.equal(ctx.busy, false);
    assert.match(nodes["pbw-row"].innerHTML, /HTTP 503|bad JSON/);
  }
  const { ctx } = harness();
  ctx.renderWidget = () => { throw new Error("render failure"); };
  await assert.rejects(ctx.refresh(false, true), /render failure/);
  assert.equal(ctx.busy, false);
});

test("upstream stars, merged-star pruning and PR size rendering survive refresh changes", async () => {
  const next = good({ repos: [snapshot({ columns: { waiting_me: [], merged: [{ number: 42 }] } })] });
  const { ctx } = harness(() => Promise.resolve({ ok: true, json: () => Promise.resolve(next) }));
  ctx.cfg.stars[repo + "#42"] = 1;
  ctx.cfg.stars[repo + "#99"] = 1;
  await ctx.refresh(false, true);
  assert.equal(ctx.cfg.stars[repo + "#42"], undefined);
  assert.equal(ctx.cfg.stars[repo + "#99"], 1);
  const card = { repo, number: 99, kind: "pr", title: "starred", files: 2, additions: 1200, deletions: 3 };
  assert.match(ctx.cardHtml(card, "waiting_me"), /pb-starred/);
  assert.match(ctx.cardHtml(card, "waiting_me"), /data-star=/);
  assert.match(ctx.cardHtml(card, "waiting_me"), /\+1\.2k/);
  assert.equal(ctx.sizeHtml({}), "");
  // Run the exact delegated star-click branch without instantiating an overlay.
  const start = source.indexOf('      var starEl = e.target.closest');
  const end = source.indexOf('      // Card click:', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext("function starClick(e) {\n" + source.slice(start, end) + "\n}", ctx);
  const classes = new Map();
  const attrs = new Map();
  const star = { getAttribute: () => repo + "#99", setAttribute: (k, v) => attrs.set(k, v), classList: { toggle: (k, v) => classes.set(k, v) }, closest: () => ({ classList: { toggle: (k, v) => classes.set(k, v) } }) };
  let stopped = false;
  ctx.starClick({ target: { closest: () => star }, stopPropagation() { stopped = true; }, preventDefault() {} });
  assert.equal(stopped, true);
  assert.equal(ctx.cfg.stars[repo + "#99"], undefined);
  assert.equal(classes.get("pb-starred"), false);
  assert.equal(attrs.get("aria-pressed"), "false");
});

test("issue inbox filters by author and keyword independently of the PR inbox", () => {
  const { ctx } = harness();
  ctx.boardMode = "issue";
  const list = [
    { number: 1, title: "RFC: alpha design", author: "alice", kind: "issue", url: "u1" },
    { number: 2, title: "RFC: beta design", author: "bob", kind: "issue", url: "u2" }
  ];
  assert.equal(ctx.inboxVisible(list).length, 2);

  ctx.cfg.issueInbox.author = "@bob";
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.inboxVisible(list))).map((c) => c.number), [2]);

  // The PR inbox filter state is a separate bucket: issue typing never leaks.
  assert.equal(ctx.cfg.inbox.author, "");
  ctx.cfg.issueInbox.author = "";
  ctx.cfg.inbox.keyword = "alpha";
  assert.equal(ctx.inboxVisible(list).length, 2);

  ctx.cfg.issueInbox.keyword = "alpha";
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.inboxVisible(list))).map((c) => c.number), [1]);
  ctx.cfg.issueInbox.keyword = "2";
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.inboxVisible(list))).map((c) => c.number), [2]);
});

test("issue inbox header has no draft switch; PR inbox keeps its own", () => {
  const { ctx } = harness();
  ctx.boardMode = "issue";
  ctx.cfg.issueInbox.author = "bob";
  const issueBar = ctx.filterBarHtml();
  assert.match(issueBar, /data-inbox-author/);
  assert.match(issueBar, /value="bob"/);
  assert.doesNotMatch(issueBar, /data-inbox-drafts/);
  assert.match(issueBar, /Only issues by this author/);

  ctx.boardMode = "pr";
  const prBar = ctx.filterBarHtml();
  assert.match(prBar, /data-inbox-drafts/);
  assert.match(prBar, /Only PRs by this author/);
});

test("issue inbox cards render without the PR-only I'll review claim button", () => {
  const { ctx } = harness();
  const card = { repo, number: 7, kind: "issue", title: "RFC alpha", author: "bob", url: "https://example.com/7", whenTs: 1 };
  assert.doesNotMatch(ctx.cardHtml(card, "inbox"), /data-claim/);
  assert.match(ctx.cardHtml(Object.assign({}, card, { kind: "pr" }), "inbox"), /data-claim/);
});

test("issue board renders its Inbox column with triage filters from the host payload", () => {
  const { ctx, nodes } = harness();
  ctx.boardMode = "issue";
  ctx.data = good({
    repos: [snapshot({
      issueColumns: {
        waiting_me: [], waiting_reporter: [], closed_recent: [],
        inbox: [{ number: 7, title: "RFC alpha", author: "bob", url: "https://example.com/7", whenTs: 1 }]
      },
      issueCounts: { waiting_me: 0, waiting_reporter: 0, inbox: 1 }
    })]
  });
  ctx.renderBoard();
  const html = nodes["pbo-body"].innerHTML;
  assert.match(html, /data-col="inbox"/);
  assert.match(html, /data-inbox-author/);
  assert.match(html, /RFC alpha/);
  assert.doesNotMatch(html, /data-inbox-drafts/);
  assert.doesNotMatch(html, /data-claim/);
  assert.equal(ctx.issueInboxRaw.length, 1);
});

test("partial review data cards carry a badge instead of disappearing", () => {
  const { ctx } = harness();
  const card = { repo, number: 8, kind: "pr", title: "reviewed PR", author: "a", url: "https://example.com/8", whenTs: 1 };
  assert.match(ctx.cardHtml(Object.assign({}, card, { partial: true }), "waiting_me"), /review data partial/);
  assert.doesNotMatch(ctx.cardHtml(Object.assign({}, card, { partial: false }), "waiting_me"), /review data partial/);
});

test("author responsiveness indicator tints @author on involved columns only with tooltip details", () => {
  const { ctx } = harness();
  const base = { repo, number: 12, kind: "pr", title: "Fix race", author: "alice", url: "https://example.com/12", whenTs: 1 };

  // Cards without authorActivity keep plain @author markup.
  const plainHtml = ctx.cardHtml(base, "waiting_me");
  assert.match(plainHtml, /<span>@alice<\/span>/);
  assert.doesNotMatch(plainHtml, /pbo-author/);

  // Fast tier on waiting_me / waiting_author tints @author + GitHub & per-PR turnaround tooltip (no dot glyph).
  const fastCard = Object.assign({}, base, {
    authorActivity: {
      tier: "fast", daysSinceActive: 0, activeDays30: 22, total30: 96,
      status: null, replyMs: 2 * 3600 * 1000, replyRounds: 2, itemLastTs: Date.now() - 3 * 3600 * 1000
    }
  });
  const fastHtml = ctx.cardHtml(fastCard, "waiting_author");
  assert.match(fastHtml, /pbo-author pbo-act-fast/);
  assert.doesNotMatch(fastHtml, /pbo-act-dot/);
  assert.match(fastHtml, /Likely fast reply/);
  assert.match(fastHtml, /active today · 22\/30d \(96 contributions\)/);
  assert.match(fastHtml, /This PR: typical reply ~2h \(2 rounds\)/);

  // Busy tier renders orange handle + busy pill + status message and expiry date.
  const busyCard = Object.assign({}, base, {
    authorActivity: {
      tier: "busy", daysSinceActive: 2, activeDays30: 15, total30: 40,
      status: { busy: true, message: "On vacation", emoji: "", expiresAt: "2026-12-20T00:00:00Z" },
      replyMs: null, replyRounds: 0, itemLastTs: 0
    }
  });
  const busyHtml = ctx.cardHtml(busyCard, "waiting_me");
  assert.match(busyHtml, /pbo-author pbo-act-busy/);
  assert.match(busyHtml, /pbo-act-busy-tag">busy</);
  assert.match(busyHtml, /On vacation \(until 2026-12-20\)/);

  // Slow tier with zero public contributions notes private-repo caveat cleanly.
  const slowCard = Object.assign({}, base, {
    kind: "issue",
    authorActivity: {
      tier: "slow", daysSinceActive: null, activeDays30: 0, total30: 0,
      status: null, replyMs: 45 * 60 * 1000, replyRounds: 1, itemLastTs: 0
    }
  });
  const slowHtml = ctx.cardHtml(slowCard, "waiting_reporter");
  assert.match(slowHtml, /pbo-author pbo-act-slow/);
  assert.match(slowHtml, /no public contributions in 30d \(may work in private repos\)/);
  assert.match(slowHtml, /This issue: typical reply ~45m \(1 round\)/);

  // Inbox, merged, closed_recent, and mine mode never show the indicator.
  for (const col of ["inbox", "merged", "closed_recent"]) {
    assert.doesNotMatch(ctx.cardHtml(fastCard, col), /pbo-author/);
  }
  ctx.boardMode = "mine";
  assert.doesNotMatch(ctx.cardHtml(fastCard, "waiting_me"), /pbo-author/);
});

// ---------- inbox relevance ordering ----------

test("inboxOrdered keeps newest-first while relevance is off and ranks by score (then recency) when on", () => {
  const { ctx } = harness();
  const cards = [
    { number: 1, title: "unscored newer", whenTs: 300 },
    { number: 2, title: "scored mid", whenTs: 100, relevance: { score: 0.6, why: "a", source: "llm" } },
    { number: 3, title: "unscored older", whenTs: 200 },
    { number: 4, title: "scored top", whenTs: 50, relevance: { score: 0.91, why: "b", source: "llm" } },
    { number: 5, title: "scored mid older", whenTs: 10, relevance: { score: 0.6, why: "c", source: "baseline" } },
  ];
  assert.deepEqual(plain(ctx.inboxOrdered(cards).map((c) => c.number)), [1, 2, 3, 4, 5], "off: host order untouched");
  ctx.cfg.inbox.relevance = true;
  assert.deepEqual(plain(ctx.inboxOrdered(cards).map((c) => c.number)), [4, 2, 5, 1, 3], "on: score desc, ties and zeros newest-first");
  ctx.boardMode = "issue";
  assert.deepEqual(plain(ctx.inboxOrdered(cards).map((c) => c.number)), [1, 2, 3, 4, 5], "issue board never reorders");
  ctx.boardMode = "pr";
  assert.equal(ctx.relevanceScore({ relevance: { score: "x" } }), 0, "garbage scores read as zero");
  assert.equal(cards.map((c) => c.number).join(","), "1,2,3,4,5", "input list is not mutated");
});

test("PR inbox header carries a relevance switch (off by default, sticky when on); the issue header does not", () => {
  const { ctx } = harness();
  const prBar = ctx.filterBarHtml();
  assert.match(prBar, /data-inbox-relevance/);
  assert.doesNotMatch(prBar, /data-inbox-relevance checked/);
  assert.match(prBar, /data-inbox-drafts checked/);
  ctx.cfg.inbox.relevance = true;
  assert.match(ctx.filterBarHtml(), /data-inbox-relevance checked/);
  ctx.boardMode = "issue";
  assert.doesNotMatch(ctx.filterBarHtml(), /data-inbox-relevance/);
});

test("score pills appear on inbox cards only while relevance sort is on and explain their source", () => {
  const { ctx } = harness();
  const card = { repo, kind: "pr", number: 7, title: "x", author: "bob", url: "https://example.com/7", whenTs: 1,
    relevance: { score: 0.82, llmScore: 0.82, why: "same <topic> as #12", source: "llm", base: 0.4, model: "glm" } };
  assert.doesNotMatch(ctx.cardHtml(card, "inbox"), /pbo-rel/);
  assert.doesNotMatch(ctx.cardHtml(Object.assign({}, card, { relevance: undefined }), "inbox"), /pbo-rel/);
  ctx.cfg.inbox.relevance = true;
  const html = ctx.cardHtml(card, "inbox");
  assert.match(html, /pbo-rel pbo-rel-hi pbo-rel-llm/);
  assert.match(html, /Relevance 82\/100 — same &lt;topic&gt; as #12/);
  assert.match(html, /Model glm 82 · author-affinity 40 · final = higher of the two/);
  assert.doesNotMatch(ctx.cardHtml(card, "waiting_me"), /pbo-rel/, "pills are inbox-only");
  const base = ctx.cardHtml(Object.assign({}, card, { relevance: { score: 0.5, why: "", source: "baseline" } }), "inbox");
  assert.match(base, /pbo-rel-mid/);
  assert.match(base, /no specific signal/);
  assert.match(base, /Author-affinity heuristic/);
  assert.match(ctx.cardHtml(Object.assign({}, card, { relevance: { score: 0.1, why: "", source: "llm" } }), "inbox"), /pbo-rel-lo/);
});

test("relevance model route and topics ride the host-synced config", () => {
  const { ctx } = harness();
  ctx.cfg.relevanceModel = "prov/model";
  ctx.cfg.relevanceInterests = "zero offload";
  const synced = ctx.syncedCfg();
  assert.equal(synced.relevanceModel, "prov/model");
  assert.equal(synced.relevanceInterests, "zero offload");
  assert.equal("inbox" in synced, false, "the sort switch itself stays per-browser");
});

test("the Inbox header warns when the host's model ranking is unavailable, only while relevance sort is on", () => {
  const { ctx } = harness();
  ctx.data = good({ repos: [snapshot({ relevance: { state: "error", error: "QUOTA: 5-hour limit reached", model: "zai/glm" } })] });
  assert.doesNotMatch(ctx.filterBarHtml(), /pbo-rel-warn/, "switch off: no warning noise");
  ctx.cfg.inbox.relevance = true;
  const bar = ctx.filterBarHtml();
  assert.match(bar, /pbo-rel-warn/);
  assert.match(bar, /⚠ model/);
  assert.match(bar, /Model ranking unavailable — showing author-affinity scores only\. \(zai\/glm\) QUOTA: 5-hour limit reached/);
  ctx.data = good({ repos: [snapshot({ relevance: { state: "ok", model: "zai/glm" } })] });
  assert.doesNotMatch(ctx.filterBarHtml(), /pbo-rel-warn/);
});

function plain(v) { return JSON.parse(JSON.stringify(v)); }

// ---------- waiting-on-me priority sort ----------

test("Waiting on me cycles new → old → priority; other sortable columns only toggle new/old", () => {
  const { ctx } = harness();
  assert.equal(ctx.nextSortDir("waiting_me", "new"), "old");
  assert.equal(ctx.nextSortDir("waiting_me", "old"), "priority");
  assert.equal(ctx.nextSortDir("waiting_me", "priority"), "new");
  assert.equal(ctx.nextSortDir("waiting_author", "old"), "new");
  assert.equal(ctx.sortDir("waiting_author"), "new");
  ctx.cfg.sort = { waiting_me: "priority", waiting_author: "priority" };
  assert.equal(ctx.sortDir("waiting_me"), "priority");
  assert.equal(ctx.sortDir("waiting_author"), "new", "a stored 'priority' on an unscored column reads as new");
});

test("priority mode orders Waiting on me by score (then recency), shows the pill with reasons, and leaves other modes alone", () => {
  const { ctx, nodes } = harness();
  const cards = [
    { number: 1, title: "stale but scored", author: "a", whenTs: 10, priority: { score: 80, parts: { clearable: 0.9, activity: 0.9, urgency: 1, solo: 1, gate: 1 }, why: ["quick to clear · 12 lines since your last review", "re-requested after changes"] } },
    { number: 2, title: "fresh unscored", author: "b", whenTs: 90 },
    { number: 3, title: "mid", author: "c", whenTs: 50, priority: { score: 45, parts: { clearable: 0.5, activity: 0.3, urgency: 0.5, solo: 0, gate: 0.6 }, why: ["CI red"] } },
  ];
  const cmp = ctx.sortCompare("priority");
  assert.deepEqual(plain([cards[2], cards[1], cards[0]].sort(cmp).map((c) => c.number)), [1, 3, 2], "score desc, unscored last");
  const a = { ...cards[0] }, b = { ...cards[0], whenTs: 20 };
  assert.ok(cmp(a, b) > 0 && cmp(b, a) < 0, "equal score → more recent first");
  ctx.cfg.sort = { waiting_me: "priority" };
  ctx.data = good({ repos: [snapshot({ counts: { waiting_me: 3, waiting_author: 0, ready_merge: 0, inbox: 0 }, columns: { waiting_me: cards, merged: [] } })] });
  ctx.renderBoard();
  const html = nodes["pbo-body"].innerHTML;
  assert.match(html, /★ priority/);
  assert.match(html, /pbo-pri pbo-rel-hi|pbo-rel pbo-rel-hi pbo-pri/);
  assert.match(html, /Priority 80\/100\nquick to clear · 12 lines since your last review\nre-requested after changes\nclearable 90 · activity 90 · urgency 100 · solo 100/);
  assert.match(html, /gate ×0.6/);
  assert.ok(html.indexOf("stale but scored") < html.indexOf("mid") && html.indexOf("mid") < html.indexOf("fresh unscored"), "rendered in priority order");
  ctx.cfg.sort = { waiting_me: "new" };
  ctx.renderBoard();
  assert.doesNotMatch(nodes["pbo-body"].innerHTML, /pbo-pri/, "no pill outside priority mode");
  assert.match(nodes["pbo-body"].innerHTML, /↓ new→old/);
  assert.ok(nodes["pbo-body"].innerHTML.indexOf("fresh unscored") < nodes["pbo-body"].innerHTML.indexOf("stale but scored"), "new mode is back to recency");
});
