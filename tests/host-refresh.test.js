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

test("ghAuthorActivities deduplicates logins, skips bots, caches hits/NOT_FOUND, and degrades silently on failure", async () => {
  const ctx = host();
  const today = new Date().toISOString().slice(0, 10);
  const calls = [];
  ctx.stub = async (args) => {
    calls.push(args);
    const logins = args.filter((a) => /^u\d+=/.test(a)).map((a) => a.split("=")[1]);
    if (logins.includes("fail-user")) return { ok: false, stderr: "gh: HTTP 502", stdout: "<html>502</html>" };
    if (logins.includes("Alice")) {
      return {
        ok: false,
        stderr: "gh: Could not resolve",
        stdout: JSON.stringify({
          data: {
            u0: {
              login: "Alice",
              status: { emoji: ":palm_tree:", message: "OOO", indicatesLimitedAvailability: true, expiresAt: "2099-01-01T00:00:00Z" },
              contributionsCollection: {
                restrictedContributionsCount: 3,
                latestRestrictedContributionDate: today,
                contributionCalendar: {
                  totalContributions: 42,
                  weeks: [{ contributionDays: [{ date: today, contributionCount: 5 }] }],
                },
              },
            },
            u1: null,
          },
          errors: [{ type: "NOT_FOUND", path: ["u1"], message: "Could not resolve" }],
        }),
      };
    }
    return {
      ok: true,
      stdout: JSON.stringify({
        data: {
          u0: {
            login: logins[0],
            status: null,
            contributionsCollection: {
              restrictedContributionsCount: 0,
              latestRestrictedContributionDate: null,
              contributionCalendar: { totalContributions: 10, weeks: [{ contributionDays: [{ date: today, contributionCount: 2 }] }] },
            },
          },
        },
      }),
    };
  };
  vm.runInContext("gh = stub", ctx);

  const first = await vm.runInContext('ghAuthorActivities(["Alice", "alice", "dependabot[bot]", "ghost-user"])', ctx);
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0].filter((a) => /^u\d+=/.test(a))), ["u0=Alice", "u1=ghost-user"]);
  assert.equal(first.get("alice").total30, 42);
  assert.equal(first.get("alice").hasPrivate, true);
  assert.equal(first.get("alice").status.busy, true);
  assert.equal(first.get("ghost-user"), null);
  assert.equal(first.has("dependabot[bot]"), false);

  // Cache hit: neither Alice nor NOT_FOUND ghost-user triggers another GraphQL call.
  const cached = await vm.runInContext('ghAuthorActivities(["ALICE", "ghost-user"])', ctx);
  assert.equal(calls.length, 1);
  assert.equal(cached.get("alice").total30, 42);
  assert.equal(cached.get("ghost-user"), null);

  // Transport 502 degrades silently without poisoning the cache.
  const failed = await vm.runInContext('ghAuthorActivities(["fail-user"])', ctx);
  assert.equal(calls.length, 2);
  assert.equal(failed.get("fail-user"), undefined);
  assert.equal(vm.runInContext('authorCache.has("fail-user")', ctx), false);

  // Concurrent single-flight deduplication for the same author across repo cycles.
  const [r1, r2] = await vm.runInContext('Promise.all([ghAuthorActivities(["carol"]), ghAuthorActivities(["Carol"])])', ctx);
  assert.equal(calls.length, 3);
  assert.equal(r1.get("carol").total30, 10);
  assert.equal(r2.get("carol").total30, 10);
});

test("authorItemStats computes median PR and issue reply time without billing pending-review draft time", () => {
  const ctx = host();
  const h = 3600 * 1000;
  const base = Date.parse("2026-12-01T10:00:00Z");
  const iso = (ms) => new Date(ms).toISOString();
  ctx.pr = {
    author: { login: "dev" },
    createdAt: iso(base - 24 * h),
    // Round 2: author pushes commit 6h after reviewer's first unanswered comment.
    commits: { nodes: [{ commit: { committedDate: iso(base + 30 * h) } }] },
    reviews: {
      nodes: [
        {
          // Reviewer drafted inline comment 1h before submitting at base+1h;
          // author replied at base+3h -> true turnaround is 2h, not 3h.
          author: { login: "rev" }, state: "CHANGES_REQUESTED", submittedAt: iso(base + 1 * h),
          comments: {
            nodes: [
              { author: { login: "rev" }, createdAt: iso(base), body: "please handle null here" },
              { author: { login: "dev" }, createdAt: iso(base + 3 * h), body: "good catch, added null guard" },
            ],
          },
        },
        // Plain approval asks nothing of the author and must not start a wait timer.
        { author: { login: "rev2" }, state: "APPROVED", submittedAt: iso(base + 5 * h), comments: { nodes: [] } },
      ],
    },
    comments: {
      nodes: [
        { author: { login: "rev" }, createdAt: iso(base + 4 * h), body: "👍" }, // trivial: ignored
        { author: { login: "rev" }, createdAt: iso(base + 24 * h), body: "also add a regression test" },
        { author: { login: "rev" }, createdAt: iso(base + 26 * h), body: "second detail before author moves" },
      ],
    },
  };
  const prStats = plain(vm.runInContext(`authorItemStats(pr, "pr", ${base + 40 * h})`, ctx));
  assert.equal(prStats.replyRounds, 2);
  assert.equal(prStats.replyMs, 4 * h); // median([2h, 6h]) = 4h
  assert.equal(prStats.authorLastTs, base + 30 * h);

  ctx.issue = {
    author: { login: "reporter" },
    createdAt: iso(base),
    comments: {
      nodes: [
        { author: { login: "me" }, createdAt: iso(base + 1 * h), body: "Can you share logs?" },
        { author: { login: "reporter" }, createdAt: iso(base + 1.5 * h), body: "Attached the full trace." },
      ],
    },
  };
  const issStats = plain(vm.runInContext(`authorItemStats(issue, "issue", ${base + 2 * h})`, ctx));
  assert.equal(issStats.replyRounds, 1);
  assert.equal(issStats.replyMs, 0.5 * h);
});

test("buildAuthorActivity classifies busy, fast, moderate, and slow tiers accurately", () => {
  const ctx = host();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const day = (n) => new Date(now - n * 86400 * 1000).toISOString().slice(0, 10);
  const run = (profile, itemStats) => {
    ctx.p = profile; ctx.s = itemStats || null;
    return plain(vm.runInContext(`buildAuthorActivity(p, s, ${now})`, ctx));
  };

  // Missing profile degrades cleanly to null.
  assert.equal(run(null, { authorLastTs: now }), null);

  // Active busy status wins over daily cadence; expired status does not.
  const busy = run({ lastActiveDate: day(0), activeDays7: 6, activeDays14: 12, activeDays30: 25, total30: 90, hasPrivate: false, status: { busy: true, message: "OOO", emoji: "", expiresAt: "2026-12-20T00:00:00Z" } });
  assert.equal(busy.tier, "busy");
  const expiredBusy = run({ lastActiveDate: day(0), activeDays7: 6, activeDays14: 12, activeDays30: 25, total30: 90, hasPrivate: false, status: { busy: true, message: "old OOO", emoji: "", expiresAt: "2026-12-01T00:00:00Z" } });
  assert.equal(expiredBusy.tier, "fast");
  assert.equal(expiredBusy.status, null);

  // Regular weekday developer checked on Monday morning (3d since Friday) stays fast.
  const mondayDev = run({ lastActiveDate: day(3), activeDays7: 4, activeDays14: 10, activeDays30: 20, total30: 60, hasPrivate: false, status: null });
  assert.equal(mondayDev.tier, "fast");

  // Private-only contributor who touched THIS PR 3h ago is recognized as fast.
  const freshPrivate = run({ lastActiveDate: "", activeDays7: 0, activeDays14: 0, activeDays30: 0, total30: 0, hasPrivate: false, status: null }, { authorLastTs: now - 3 * 3600 * 1000, replyMs: null, replyRounds: 0 });
  assert.equal(freshPrivate.tier, "fast");

  // Occasional contributor active 5d ago lands in moderate.
  const occasional = run({ lastActiveDate: day(5), activeDays7: 1, activeDays14: 2, activeDays30: 5, total30: 12, hasPrivate: false, status: null });
  assert.equal(occasional.tier, "moderate");

  // Inactive 20d ago (or private-only untouched 15d) lands in slow.
  const stale = run({ lastActiveDate: day(20), activeDays7: 0, activeDays14: 0, activeDays30: 1, total30: 2, hasPrivate: false, status: null }, { authorLastTs: now - 20 * 86400 * 1000, replyMs: null, replyRounds: 0 });
  assert.equal(stale.tier, "slow");
});

test("collect enriches involved PR and issue columns only and never queries inbox, merged, or closed authors", async () => {
  const ctx = host();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const earlier = new Date(nowMs - 2 * 3600 * 1000).toISOString();
  const queried = [];
  ctx.search = async (_repo, qualifiers) => {
    if (!qualifiers.length) return [{ number: 50, title: "inbox PR", author: { login: "inbox-author" }, createdAt: now, updatedAt: now }];
    if (qualifiers[0] === "review-requested:me") return [{ number: 10, updatedAt: now }];
    if (qualifiers[0] === "reviewed-by:me") return [
      { number: 11, updatedAt: now },
      { number: 12, state: "merged", author: { login: "merged-author" }, closedAt: now, updatedAt: now },
    ];
    return [];
  };
  ctx.issueSearch = async (_repo, qualifiers) => {
    if (!qualifiers.length) return [{ number: 60, title: "inbox issue", author: { login: "inbox-iss-author" }, createdAt: now, updatedAt: now }];
    if (qualifiers[0] === "assignee:me") return [{ number: 20, updatedAt: now }];
    if (qualifiers[0] === "involves:me") return [{ number: 21, state: "CLOSED", author: { login: "closed-author" }, closedAt: now, updatedAt: now }];
    return [];
  };
  ctx.details = async () => Object.assign([
    { number: 10, state: "OPEN", title: "needs me", author: { login: "alice" }, createdAt: earlier, updatedAt: now, reviews: { nodes: [] }, comments: { nodes: [] }, commits: { nodes: [] } },
    {
      number: 11, state: "OPEN", title: "waiting author", author: { login: "bob" }, createdAt: earlier, updatedAt: now,
      reviews: { nodes: [{ author: { login: "me" }, state: "CHANGES_REQUESTED", submittedAt: now, comments: { nodes: [] } }] },
      comments: { nodes: [] }, commits: { nodes: [] },
    },
  ], { failedNumbers: [], warnings: [] });
  ctx.issueDetails = async () => Object.assign([
    { number: 20, state: "OPEN", title: "bug", author: { login: "carol" }, createdAt: earlier, updatedAt: now, comments: { nodes: [] } },
  ], { failedNumbers: [], warnings: [] });
  ctx.authorFetch = async (logins) => {
    queried.push(...logins);
    const today = new Date(nowMs).toISOString().slice(0, 10);
    const m = new Map();
    for (const u of logins) {
      m.set(u.toLowerCase(), { lastActiveDate: today, activeDays7: 5, activeDays14: 10, activeDays30: 20, total30: 50, hasPrivate: false, status: null });
    }
    return m;
  };
  vm.runInContext("ghSearch = search; ghSearchIssues = issueSearch; ghDetails = details; ghIssueDetails = issueDetails; ghAuthorActivities = authorFetch", ctx);

  const res = await vm.runInContext('collect("o/r", "me", 30)', ctx);
  assert.deepEqual([...new Set(queried)].sort(), ["alice", "bob", "carol"]);
  assert.equal(res.columns.waiting_me[0].authorActivity.tier, "fast");
  assert.equal(res.columns.waiting_author[0].authorActivity.tier, "fast");
  assert.equal(res.columns.inbox[0].authorActivity, undefined);
  assert.equal(res.columns.merged[0].authorActivity, undefined);
  assert.equal(res.issueColumns.waiting_me[0].authorActivity.tier, "fast");
  assert.equal(res.issueColumns.inbox[0].authorActivity, undefined);
  assert.equal(res.issueColumns.closed_recent[0].authorActivity, undefined);
});
