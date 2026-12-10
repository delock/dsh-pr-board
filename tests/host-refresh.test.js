import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const source = (await readFile(new URL("../index.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "")
  .replace(/^export /gm, "")
  .replace(/^loadSnapshot\(\);$/m, "");
function host() {
  const ctx = vm.createContext({
    console, URL, Buffer, homedir: () => "/test", join: (...v) => v.join("/"),
    setTimeout: () => ({ unref() {} }), clearTimeout() {},
    readFile: async () => { throw new Error("no snapshot"); }, writeFile: async () => {},
  });
  vm.runInContext(source, ctx);
  return ctx;
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test("nonzero gh with partial GraphQL data retains healthy aliases and retries only the broken PR", async () => {
  const ctx = host();
  const calls = [];
  ctx.stub = async (args) => {
    const query = args.find((s) => s.startsWith("query=")); calls.push(query);
    if (calls.length === 1) return {
      ok: false, stderr: "gh: internal error", stdout: JSON.stringify({
        data: { repository: { p0: { number: 1 }, p1: { number: 2, reviews: null }, p2: { number: 3 } } },
        errors: [{ type: "INTERNAL", path: ["repository", "p1", "reviews", "nodes", 2], message: "broken review" }],
      }),
    };
    return { ok: false, stdout: JSON.stringify({ data: { repository: { p0: { number: 2 } } }, errors: [
      { type: "INTERNAL", path: ["repository", "p0", "reviews", "nodes", 2], message: "broken review" },
    ] }) };
  };
  vm.runInContext("gh = stub", ctx);
  const result = await vm.runInContext('ghAliasedDetails("owner", "repo", [1,2,3], "pullRequest", "number reviews{nodes{state}}")', ctx);
  assert.deepEqual(plain(result), [{ number: 1 }, { number: 3 }]);
  assert.deepEqual(plain(result.failedNumbers), [2]);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /number:2/);
  assert.doesNotMatch(calls[1], /number:[13]/);
  assert.match(result.warnings.join(" "), /#2/);
});

test("mixed alias errors retry the INTERNAL alias without retrying a forbidden peer", async () => {
  const ctx = host(); const calls = [];
  ctx.stub = async (args) => {
    calls.push(args.find((s) => s.startsWith("query=")));
    return calls.length === 1 ? {
      ok: false, stdout: JSON.stringify({
        data: { repository: { p0: { number: 1 }, p1: { number: 2 }, p2: { number: 3 } } },
        errors: [
          { type: "FORBIDDEN", path: ["repository", "p0", "reviews"], message: "forbidden" },
          { type: "INTERNAL", path: ["repository", "p1", "reviews"], message: "temporary" },
        ],
      }),
    } : { ok: true, stdout: JSON.stringify({ data: { repository: { p0: { number: 2 } } } }) };
  };
  vm.runInContext("gh = stub", ctx);
  const result = await vm.runInContext('ghAliasedDetails("o", "r", [1,2,3], "pullRequest", "number")', ctx);
  assert.deepEqual(plain(result), [{ number: 2 }, { number: 3 }]);
  assert.deepEqual(plain(result.failedNumbers), [1]);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /number:2/);
  assert.doesNotMatch(calls[1], /number:[13]/);
});

test("successful targeted retry restores the affected PR without duplicate peers", async () => {
  const ctx = host(); let n = 0;
  ctx.stub = async () => ++n === 1 ? {
    ok: false, stdout: JSON.stringify({ data: { repository: { p0: { number: 1 } } }, errors: [
      { type: "INTERNAL", path: ["repository", "p0", "reviews"], message: "blip" },
    ] }),
  } : { ok: true, stdout: JSON.stringify({ data: { repository: { p0: { number: 1 } } } }) };
  vm.runInContext("gh = stub", ctx);
  const result = await vm.runInContext('ghAliasedDetails("o", "r", [1], "pullRequest", "number")', ctx);
  assert.deepEqual(plain(result), [{ number: 1 }]);
  assert.equal(result.warnings.length, 0);
  assert.equal(result.failedNumbers.length, 0);
});

test("transport and unscoped GraphQL failures yield explicit partial warnings, not invented detail data", async () => {
  for (const reply of [
    { ok: false, stderr: "Bad credentials", stdout: "" },
    { ok: true, stdout: "invalid json" },
    { ok: false, stdout: JSON.stringify({ errors: [{ type: "INTERNAL", path: ["repository"], message: "failed" }] }) },
  ]) {
    const ctx = host(); ctx.stub = async () => reply; vm.runInContext("gh = stub", ctx);
    const result = await vm.runInContext('ghAliasedDetails("o", "r", [1,2], "issue", "number")', ctx);
    assert.equal(result.length, 0);
    assert.deepEqual(plain(result.failedNumbers), [1, 2]);
    assert.ok(result.warnings.length);
  }
});

test("a single unreadable review node keeps the PR and flags partial review data", async () => {
  const ctx = host(); let calls = 0;
  ctx.stub = async () => {
    calls++;
    return { ok: false, stdout: JSON.stringify({
      data: { repository: { p0: { number: 1, reviews: { nodes: [{ author: { login: "a" }, state: "COMMENTED" }, null] } } } },
      errors: [{ type: "INTERNAL", path: ["repository", "p0", "reviews", "nodes", 1], message: "boom" }],
    }) };
  };
  vm.runInContext("gh = stub", ctx);
  const out = await vm.runInContext('ghAliasedDetails("o", "r", [1], "pullRequest", "number reviews{nodes{state}}")', ctx);
  assert.equal(calls, 2); // one targeted retry, then partial acceptance
  assert.deepEqual(plain(out).map((p) => p.number), [1]);
  assert.equal(out[0].reviews.nodes.length, 1);
  assert.equal(out[0].partialReviews, true);
  assert.deepEqual(plain(out.failedNumbers), []);
  assert.match(out.warnings.join(" "), /unreadable review node/);
});

test("review-node errors without a visible null node still fail closed", async () => {
  const ctx = host(); let calls = 0;
  ctx.stub = async () => {
    calls++;
    return { ok: false, stdout: JSON.stringify({
      data: { repository: { p0: { number: 1, reviews: { nodes: [] } } } },
      errors: [{ type: "INTERNAL", path: ["repository", "p0", "reviews", "nodes", 0], message: "boom" }],
    }) };
  };
  vm.runInContext("gh = stub", ctx);
  const out = await vm.runInContext('ghAliasedDetails("o", "r", [1], "pullRequest", "number reviews{nodes{state}}")', ctx);
  assert.equal(calls, 2);
  assert.deepEqual(plain(out), []);
  assert.deepEqual(plain(out.failedNumbers), [1]);
});

test("collect filters dormant detail requests and updates Inbox despite PR and issue detail failures", async () => {
  const ctx = host(); const now = new Date().toISOString();
  ctx.search = async (_repo, qualifiers) => qualifiers.length
    ? [{ number: 8905, updatedAt: now, author: { login: "author" } }, { number: 7, updatedAt: "2020-01-01T00:00:00Z" }]
    : [{ number: 9176, title: "latest", author: { login: "new-author" }, createdAt: now, updatedAt: now }];
  ctx.issueSearch = async () => [{ number: 100, updatedAt: now }];
  ctx.details = async (_o, _n, numbers) => {
    assert.deepEqual(plain(numbers), [8905]);
    return Object.assign([], { failedNumbers: [8905], warnings: ["pullRequest #8905 broken review"] });
  };
  ctx.issueDetails = async () => Object.assign([], { failedNumbers: [100], warnings: ["issue #100 timeout"] });
  vm.runInContext("ghSearch = search; ghSearchIssues = issueSearch; ghDetails = details; ghIssueDetails = issueDetails", ctx);
  const result = await vm.runInContext('collect("owner/repo", "me", 30)', ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.columns.inbox).map((p) => p.number), [9176]);
  assert.equal(result.counts.inbox, 1);
  assert.match(result.warning, /8905/);
  assert.match(result.warning, /100/);
  assert.ok(result.generatedAt);
});

test("partial refresh retains only failed classifications and keeps fresh Inbox", () => {
  const ctx = host();
  ctx.next = { incomplete: { pr: [2], issue: [10] },
    columns: { waiting_me: [{ number: 1, whenTs: 3 }], waiting_author: [], ready_merge: [], inbox: [{ number: 9176 }] },
    counts: {}, issueColumns: { waiting_me: [], waiting_reporter: [] }, issueCounts: {} };
  ctx.previous = { columns: { waiting_me: [{ number: 2, whenTs: 1 }, { number: 99, whenTs: 2 }], inbox: [{ number: 8 }] },
    issueColumns: { waiting_reporter: [{ number: 10, whenTs: 1 }] } };
  vm.runInContext("retainIncompleteCards(next, previous)", ctx);
  assert.deepEqual(ctx.next.columns.waiting_me.map((p) => p.number), [1, 2]);
  assert.equal(ctx.next.columns.waiting_me[1].stale, true);
  assert.equal(ctx.next.counts.waiting_me, 2);
  assert.deepEqual(ctx.next.columns.inbox.map((p) => p.number), [9176]);
  assert.equal(ctx.next.issueCounts.waiting_reporter, 1);
});

test("failed targeted retry does not mark healthy aliases or later chunks failed", async () => {
  const ctx = host(); let call = 0;
  ctx.stub = async () => {
    call++;
    if (call === 2) return { ok: false, stderr: "connection reset", stdout: "" };
    const repository = {};
    for (let j = 0; j < (call === 1 ? 25 : 1); j++) repository["p" + j] = { number: call === 1 ? j + 1 : 26 };
    return { ok: call !== 1, stdout: JSON.stringify({ data: { repository }, ...(call === 1 ? { errors: [
      { type: "INTERNAL", path: ["repository", "p1", "reviews"], message: "broken" },
    ] } : {}) }) };
  };
  vm.runInContext("gh = stub", ctx);
  const result = await vm.runInContext('ghAliasedDetails("o", "r", Array.from({length:26}, (_,i) => i+1), "pullRequest", "number")', ctx);
  assert.deepEqual(plain(result).map((p) => p.number), Array.from({ length: 26 }, (_, i) => i + 1).filter((n) => n !== 2));
  assert.deepEqual(plain(result.failedNumbers), [2]);
  assert.equal(call, 3);
  assert.match(result.warnings.join(" "), /connection reset/);
});

test("collect refuses an errored alias with no readable review data left", async () => {
  const ctx = host(); const now = new Date().toISOString(); const classified = [];
  ctx.search = async (_repo, qualifiers) => qualifiers.length
    ? [1, 2].map((number) => ({ number, updatedAt: now }))
    : [{ number: 3, author: { login: "new" }, updatedAt: now }];
  ctx.issueSearch = async () => [];
  ctx.classifier = (d) => { classified.push(d.number); return { state: "waiting_me" }; };
  ctx.stub = async (args) => {
    const query = args.find((s) => s.startsWith("query="));
    const retry = !query.includes("number:1");
    return { ok: false, stdout: JSON.stringify({ data: { repository: retry ? { p0: { number: 2, state: "OPEN", updatedAt: now } } : {
      p0: { number: 1, state: "OPEN", updatedAt: now, changedFiles: 4, additions: 8, deletions: 2 },
      p1: { number: 2, state: "OPEN", updatedAt: now, reviews: { nodes: [] } },
    } }, errors: [{ type: "INTERNAL", path: ["repository", retry ? "p0" : "p1", "reviews", "nodes", 0], message: "missing review" }] }) };
  };
  vm.runInContext("gh = stub; ghSearch = search; ghSearchIssues = issueSearch; classify = classifier", ctx);
  const result = await vm.runInContext('collect("o/r", "me", 30)', ctx);
  assert.deepEqual(classified, [1]);
  assert.deepEqual(plain(result.incomplete.pr), [2]);
  assert.equal(result.columns.inbox[0].number, 3);
  const healthy = result.columns.waiting_me[0];
  assert.deepEqual([healthy.files, healthy.additions, healthy.deletions], [4, 8, 2]);
});

test("collect classifies a PR whose review node is unreadable and marks the card partial", async () => {
  const ctx = host(); const now = new Date().toISOString();
  ctx.search = async (_repo, qualifiers) => qualifiers.length ? [{ number: 5, updatedAt: now }] : [];
  ctx.issueSearch = async () => [];
  const review = { author: { login: "me" }, state: "COMMENTED", submittedAt: "2026-12-01T00:00:00Z", comments: { nodes: [] } };
  ctx.details = async () => Object.assign([{
    number: 5, state: "OPEN", updatedAt: now, createdAt: now,
    author: { login: "author" },
    comments: { nodes: [{ author: { login: "author" }, createdAt: now, body: "addressed the feedback" }] },
    reviews: { nodes: [review] }, partialReviews: true,
  }], { failedNumbers: [], warnings: ["pullRequest #5 classified with 1 unreadable review node(s) — partial review data"] });
  ctx.issueDetails = async () => Object.assign([], { failedNumbers: [], warnings: [] });
  vm.runInContext("ghSearch = search; ghSearchIssues = issueSearch; ghDetails = details; ghIssueDetails = issueDetails", ctx);
  const result = await vm.runInContext('collect("o/r", "me", 30)', ctx);
  assert.deepEqual(plain(result.columns.waiting_me).map((p) => p.number), [5]);
  assert.equal(result.columns.waiting_me[0].partial, true);
  assert.deepEqual(plain(result.incomplete.pr), []);
  assert.match(result.warning, /partial review data/);
});

test("rolling refresh is single-flight and commits partial results without freezing Inbox", async () => {
  const ctx = host(); let resolve; let calls = 0;
  const previous = { ok: true, generatedAt: "old", columns: { waiting_me: [{ number: 2, whenTs: 1 }], waiting_author: [{ number: 99 }], ready_merge: [], inbox: [{ number: 8 }] },
    counts: {}, issueColumns: { waiting_me: [], waiting_reporter: [] }, issueCounts: {} };
  ctx.previous = previous;
  ctx.collector = () => { calls++; return new Promise((r) => { resolve = r; }); };
  vm.runInContext('cache.set("key", {at:0, refreshing:false, promise:Promise.resolve(previous)})', ctx);
  const run = () => vm.runInContext('rollingRefresh(cache, "key", 8000, collector)', ctx);
  assert.equal((await run()).refreshing, true);
  assert.equal((await run()).columns.inbox[0].number, 8);
  assert.equal(calls, 1);
  resolve({ ok: true, generatedAt: "new", incomplete: { pr: [2], issue: [] },
    columns: { waiting_me: [{ number: 1, whenTs: 2 }], waiting_author: [], ready_merge: [], inbox: [{ number: 9 }] },
    counts: {}, issueColumns: { waiting_me: [], waiting_reporter: [] }, issueCounts: {} });
  const completed = await vm.runInContext('cache.get("key").promise', ctx);
  assert.equal(completed.refreshing, false);
  assert.equal(vm.runInContext('cache.get("key").refreshing', ctx), false);
  assert.equal(vm.runInContext('progressReg.has("key")', ctx), false);
  assert.deepEqual(plain(completed.columns.waiting_me).map((p) => p.number), [1, 2]);
  assert.equal(completed.columns.waiting_me[1].stale, true);
  assert.equal(previous.columns.waiting_me[0].stale, undefined);
  assert.deepEqual(plain(completed.columns.waiting_author), []);
  assert.equal((await run()).columns.inbox[0].number, 9);
  assert.equal(calls, 1);
});

test("cold rolling refresh reports loading without restarting the pending collection", async () => {
  const ctx = host(); let resolve; let calls = 0;
  ctx.collector = () => { calls++; return new Promise((r) => { resolve = r; }); };
  const run = () => vm.runInContext('rollingRefresh(cache, "cold", 8000, collector)', ctx);
  const first = run();
  assert.equal((await run()).loading, true);
  assert.equal(calls, 1);
  resolve({ ok: true, columns: { inbox: [{ number: 9 }] } });
  assert.equal((await first).columns.inbox[0].number, 9);
  assert.equal((await run()).columns.inbox[0].number, 9);
  assert.equal(calls, 1);
});

test("PR size fields survive upstream synchronization and preserve zero versus missing", () => {
  const ctx = host();
  assert.match(vm.runInContext("DETAIL_FIELDS", ctx), /changedFiles additions deletions/);
  const sized = vm.runInContext('card({changedFiles:0, additions:0, deletions:0}, "waiting_me")', ctx);
  assert.deepEqual([sized.files, sized.additions, sized.deletions], [0, 0, 0]);
  const searchOnly = vm.runInContext('card({}, "inbox")', ctx);
  assert.deepEqual([searchOnly.files, searchOnly.additions, searchOnly.deletions], [null, null, null]);
});

test("multi-repo response uses each snapshot timestamp and propagates partial warning", async () => {
  const ctx = host();
  ctx.board = async () => ({ ok: true, generatedAt: "2026-11-25T00:00:00Z", warning: "partial", counts: {}, columns: {} });
  ctx.mine = async () => ({ ok: true });
  vm.runInContext("boardData = board; boardDataMine = mine", ctx);
  const result = await vm.runInContext('boardDataMulti(["owner/repo"], "me", false, 30)', ctx);
  assert.equal(result.repos[0].generatedAt, "2026-11-25T00:00:00Z");
  assert.equal(result.repos[0].warning, "partial");
});

test("issue inbox triages newest untouched issues and excludes involved, self-authored and dormant ones", async () => {
  const ctx = host();
  const now = new Date().toISOString();
  ctx.search = async () => [];
  ctx.issueSearch = async (_repo, qualifiers) => {
    // Empty qualifiers = the newest-open-issues pool; every other call is one
    // of the involvement searches (assigned / mentioned / commented / involves).
    if (!qualifiers.length) {
      return [
        { number: 1, title: "new RFC", author: { login: "reporter" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: now },
        { number: 2, title: "my own issue", author: { login: "me" }, createdAt: "2026-12-02T00:00:00Z", updatedAt: now },
        { number: 3, title: "involved RFC", author: { login: "reporter" }, createdAt: "2026-12-03T00:00:00Z", updatedAt: now },
        { number: 4, title: "dormant RFC", author: { login: "reporter" }, createdAt: "2020-01-01T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z" },
      ];
    }
    return [{ number: 3, updatedAt: now }];
  };
  ctx.issueDetails = async (_owner, _name, numbers) => Object.assign(
    numbers.map((n) => ({ number: n, state: "OPEN", updatedAt: now, author: { login: "reporter" }, createdAt: now, comments: { nodes: [] } })),
    { failedNumbers: [], warnings: [] }
  );
  vm.runInContext("ghSearch = search; ghSearchIssues = issueSearch; ghIssueDetails = issueDetails", ctx);
  const result = await vm.runInContext('collect("owner/repo", "me", 30)', ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.issueColumns.inbox).map((i) => i.number), [1]);
  assert.equal(result.issueCounts.inbox, 1);
  // #3 is involved, so it belongs to the support queue, not the inbox.
  assert.equal(result.issueCounts.waiting_me, 1);
  assert.deepEqual(plain(result.issueColumns.waiting_me).map((i) => i.number), [3]);
  // #2 (mine) and #4 (dormant) appear in neither column.
  assert.doesNotMatch(JSON.stringify(plain(result.issueColumns)), /"number":(2|4)[,}]/);
});
