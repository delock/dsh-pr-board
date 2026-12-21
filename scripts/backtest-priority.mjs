#!/usr/bin/env node
// Backtest for the "Waiting on me" priority order.
// ---------------------------------------------------------------
// Rebuilds, from the review timeline of every PR I reviewed, the episodes
// during which the PR was waiting on me — from the author's first action
// after my previous review/comment until my next one. Any two episodes that
// overlap in time were "both waiting on me at once", and whichever I handled
// first is the ground truth. Each candidate criterion is then scored by how
// often it ranks the handled-first PR above the other (pairwise concordance),
// and a small logistic model is fit on the pairwise differences to see how
// much the criteria buy together.
//
// Usage:
//   node scripts/backtest-priority.mjs --repo owner/name --user me [--days 180]
//        [--min-gap-min 10] [--json] [--verbose]
// Notes: size/CI are CURRENT PR facts (history is not available through the
// CLI), so "size" is a proxy for the size at the time; CI is not evaluated.

import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { priorityScore } from "../lib/priority.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith("--")) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"]);
  return acc;
}, []));
const repo = args.repo, user = args.user;
if (!repo || !user) { console.error("usage: --repo owner/name --user me [--days 180] [--min-gap-min 10] [--json] [--verbose]"); process.exit(2); }
const DAYS = parseInt(args.days || "180", 10);
const MIN_GAP = parseInt(args["min-gap-min"] || "10", 10) * 60000;
const JSON_OUT = args.json === "true";
const VERBOSE = args.verbose === "true";
const log = (...a) => { if (!JSON_OUT) console.error(...a); };

const ts = (v) => (v ? Date.parse(v) : 0);
const t0 = Date.now();
const login = (x) => (x && x.login) || "";
const isBot = (l) => !l || /\[bot\]$/i.test(l) || l === "github-actions";
const [owner, name] = repo.split("/");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function gh(argsArr, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile("gh", argsArr, { timeout: timeoutMs || 90000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error("gh failed: " + String(stderr || err.message).split("\n")[0]));
      resolve(stdout);
    });
  });
}
async function ghJson(a) { return JSON.parse(await gh(a)); }

// Step 1: the list of PRs I reviewed (search API, no timeline fields — a
// bulk timeline query trips GitHub's nested-node budget and fails whole pages
// on a single unreadable review node). Step 2: one `gh pr view --json` per PR
// for the timeline, four at a time; a PR whose view fails is skipped, never
// the whole run.
const CACHE = `scripts/.cache/priority-${owner}-${name}-${user}-${DAYS}d.json`;
let prs = [], commitSizes = new Map();
let loaded = false;
try {
  const c = JSON.parse(await readFile(CACHE, "utf8"));
  if (Array.isArray(c.prs) && c.prs.length) { prs = c.prs; commitSizes = new Map(c.commitSizes); loaded = true; log(`loaded ${prs.length} PRs from cache (${CACHE}; delete it to refetch)`); }
} catch (e) { /* no cache */ }
if (!loaded) {
const LIST_FIELDS = "number,title,author,createdAt,state";
const VIEW_FIELDS = "number,title,author,createdAt,updatedAt,closedAt,state,isDraft,mergeable,additions,deletions,changedFiles,reviews,comments,commits";
const listed = (await ghJson(["pr", "list", "--repo", repo, "--state", "all", "--search", `reviewed-by:${user}`, "--limit", "300", "--json", LIST_FIELDS]))
  .filter((p) => login(p.author) !== user && Date.now() - ts(p.createdAt) < DAYS * 86400000)
  .sort((a, b) => ts(a.createdAt) - ts(b.createdAt));
for (let i = 0; i < listed.length; i += 4) {
  await Promise.all(listed.slice(i, i + 4).map(async (p) => {
    try {
      const v = JSON.parse(await gh(["pr", "view", String(p.number), "--repo", repo, "--json", VIEW_FIELDS]));
      prs.push(v);
    } catch (e) { log(`#${p.number}: timeline unavailable (${e.message.slice(0, 80)})`); }
  }));
  await sleep(400);
}
// Per-commit line counts via GraphQL, three PRs (× 50 commits) per query —
// larger chunks exceed GitHub's nested-node budget.
for (let i = 0; i < prs.length; i += 3) {
  const chunk = prs.slice(i, i + 3);
  const aliases = chunk.map((p, j) => `p${j}: pullRequest(number:${p.number}){ commits(first:50){ nodes { commit { committedDate additions deletions } } } }`).join(" ");
  try {
    const data = JSON.parse(await gh(["api", "graphql", "-f", `query={repository(owner:"${owner}",name:"${name}"){${aliases}}}`]));
    chunk.forEach((p, j) => {
      const nodes = data.data.repository["p" + j].commits.nodes;
      commitSizes.set(p.number, nodes.map((n) => ({ ts: ts(n.commit.committedDate), lines: (n.commit.additions || 0) + (n.commit.deletions || 0) })));
    });
  } catch (e) { log(`commit sizes unavailable for #${chunk.map((p) => p.number).join(",#")}: ${e.message.slice(0, 60)}`); }
  await sleep(300);
}
prs.sort((a, b) => ts(a.createdAt) - ts(b.createdAt));
log(`repo ${repo} · ${prs.length}/${listed.length} reviewed PRs loaded (${DAYS}d) · commit sizes for ${[...commitSizes.values()].filter((v) => v.some((c) => c.lines > 0)).length}`);
await mkdir("scripts/.cache", { recursive: true }).catch(() => {});
writeFile(CACHE, JSON.stringify({ prs, commitSizes: [...commitSizes] })).catch(() => {});
}
if (!prs.length) { console.error(`no reviewed PRs for ${user} in ${repo} within ${DAYS} days`); process.exit(1); }

// ---------- episode reconstruction ----------
// Events on a PR, with a side: me / author / other.
function events(p) {
  const ev = [];
  for (const r of p.reviews || []) if (ts(r.submittedAt)) ev.push({ t: ts(r.submittedAt), side: login(r.author) === user ? "me" : (login(r.author) === login(p.author) ? "author" : (isBot(login(r.author)) ? "bot" : "other")), kind: "review", state: r.state });
  for (const c of p.comments || []) if (ts(c.createdAt)) ev.push({ t: ts(c.createdAt), side: login(c.author) === user ? "me" : (login(c.author) === login(p.author) ? "author" : (isBot(login(c.author)) ? "bot" : "other")), kind: "comment" });
  for (const c of commitSizes.get(p.number) || []) ev.push({ t: c.ts, side: "author", kind: "commit" });
  return ev.filter((e) => e.side !== "bot").sort((a, b) => a.t - b.t);
}

const REASON_WEIGHT = { "re-request": 1.0, "author-responded": 0.85, "review-requested": 0.55, "new-commits-after-approve": 0.3 };
const episodes = [];
for (const p of prs) {
  const ev = events(p);
  const myActions = ev.filter((e) => e.side === "me").map((e) => e.t);
  const author = login(p.author);
  for (let k = 0; k < myActions.length; k++) {
    const prev = k === 0 ? 0 : myActions[k - 1];
    const end = myActions[k];
    const between = ev.filter((e) => e.t > prev && e.t < end);
    const authorEvents = between.filter((e) => e.side === "author");
    const start = k === 0 ? ts(p.createdAt) : (authorEvents.length ? authorEvents[0].t : 0);
    if (!start) continue; // I acted again with nothing new from the author: not a waiting episode
    const myPrevReviews = ev.filter((e) => e.side === "me" && e.kind === "review" && e.t <= prev);
    const lastState = myPrevReviews.length ? myPrevReviews[myPrevReviews.length - 1].state : "";
    const reason = k === 0 ? "review-requested" : (lastState === "APPROVED" ? "new-commits-after-approve" : (lastState === "CHANGES_REQUESTED" ? "re-request" : "author-responded"));
    episodes.push({ pr: p.number, title: p.title, author, k, start, end, reason, prev, createdAt: ts(p.createdAt), ev, p });
  }
}
log(`${episodes.length} waiting-on-me episodes reconstructed`);

// Features of episode e as seen at reference time T (both episodes pending).
function feat(e, T) {
  const p = e.p;
  const sincePrev = (e.ev || []).filter((x) => x.t > e.prev && x.t <= T);
  const authorSince = sincePrev.filter((x) => x.side === "author");
  const lastAuthor = authorSince.length ? authorSince[authorSince.length - 1].t : e.start;
  const sizes = commitSizes.get(p.number) || [];
  const increment = sizes.filter((c) => c.ts > e.prev && c.ts <= T).reduce((s, c) => s + c.lines, 0);
  const total = (p.additions || 0) + (p.deletions || 0);
  const others = sincePrev.some((x) => x.side === "other" && x.kind === "review");
  const waitDays = Math.max(0, (T - e.start) / 86400000);
  const authorIdleH = Math.max(0, (T - lastAuthor) / 3600000);
  return {
    reason: e.reason,
    urgency: REASON_WEIGHT[e.reason],
    waitLog: Math.log1p(waitDays),
    size: total,
    sizeLog: Math.log1p(total),
    increment,
    incrementLog: Math.log1p(increment),
    authorIdleLog: Math.log1p(authorIdleH),
    othersEngaged: others ? 1 : 0,
    ageLog: Math.log1p(Math.max(0, (T - e.createdAt) / 86400000)),
    newer: T - e.createdAt, // larger = PR created more recently (board's current new→old uses whenTs ≈ last activity)
    lastActivity: T - lastAuthor, // smaller = more recent activity → board "newest first" would put it first
  };
}

// Author affinity at T: decayed count of this author's PRs I had reviewed before T.
const reviewedAt = new Map(); // author -> [ts of my first review on their PRs]
for (const p of prs) {
  const first = (p.reviews || []).filter((r) => login(r.author) === user && ts(r.submittedAt)).map((r) => ts(r.submittedAt)).sort((a, b) => a - b)[0];
  if (!first) continue;
  const a = login(p.author).toLowerCase();
  if (!reviewedAt.has(a)) reviewedAt.set(a, []);
  reviewedAt.get(a).push({ t: first, exclude: p.number });
}
function affinity(author, T, excludeNum) {
  let d = 0;
  for (const r of reviewedAt.get(author.toLowerCase()) || []) {
    if (r.t < T && r.exclude !== excludeNum) d += Math.exp(-(T - r.t) / (30 * 86400000));
  }
  return 1 - Math.exp(-0.5 * d);
}

// ---------- pairs ----------
const pairs = [];
for (let i = 0; i < episodes.length; i++) {
  for (let j = i + 1; j < episodes.length; j++) {
    const a = episodes[i], b = episodes[j];
    if (a.pr === b.pr) continue;
    const T = Math.max(a.start, b.start);
    if (!(a.start < b.end && b.start < a.end)) continue;
    if (T >= Math.min(a.end, b.end)) continue;
    if (Math.abs(a.end - b.end) < MIN_GAP) continue; // handled in one sitting: no order information
    const first = a.end < b.end ? a : b, second = first === a ? b : a;
    const fa = Object.assign(feat(first, T), { affinity: affinity(first.author, T, first.pr) });
    const fb = Object.assign(feat(second, T), { affinity: affinity(second.author, T, second.pr) });
    pairs.push({ T, first: fa, second: fb, a: first === a ? "a" : "b", pa: a.pr, pb: b.pr });
  }
}
log(`${pairs.length} overlapping episode pairs with a clear handling order`);
if (!pairs.length) { console.error("no pairs"); process.exit(1); }

// ---------- single-criterion concordance ----------
// Each criterion is "higher = should be first". Ties count 0.5.
const conc = (key) => {
  let s = 0, n = 0;
  for (const p of pairs) {
    const d = p.first[key] - p.second[key];
    if (d === 0) continue;
    n++; if (d > 0) s++; else if (d === 0) s += 0.5;
  }
  return { c: n ? s / n : 0, n };
};
const neg = (key) => { const r = conc(key); return { c: 1 - r.c, n: r.n }; };
// The shipped formula (lib/priority.js) scored on the same pairs, without the
// CI/mergeable/draft gates the backtest cannot see.
const product = (row, T) => priorityScore({ reason: row.reason, lastActionTs: T - row.lastActivity, nowMs: T, lines: row.size, linesToRead: row.increment, othersEngaged: !!row.othersEngaged, ci: "SUCCESS", mergeable: "MERGEABLE", isDraft: false }).score;
let ps = 0, pn = 0;
for (const p of pairs) { const d = product(p.first, p.T) - product(p.second, p.T); if (d === 0) continue; pn++; if (d > 0) ps++; }
const criteria = [
  ["SHIPPED formula (lib/priority.js, no CI gate)", { c: ps / pn, n: pn }],
  ["newest activity first (board today, by last touch)", neg("lastActivity")],
  ["newest PR first (board today, by createdAt)", (conc("newer"))],
  ["oldest waiting first (FIFO)", conc("waitLog")],
  ["reason urgency (re-request > responded > requested > after-approve)", conc("urgency")],
  ["smallest total size first", neg("sizeLog")],
  ["smallest increment since my last action first", neg("incrementLog")],
  ["author affinity (frequently reviewed authors first)", conc("affinity")],
  ["author active right now (idle hours, lower first)", neg("authorIdleLog")],
  ["no other maintainer engaged yet", neg("othersEngaged")],
  ["older PR first", neg("newer")],
];
// ---------- logistic fit on pairwise differences ----------
const ALL_FEATS = ["urgency", "waitLog", "sizeLog", "incrementLog", "affinity", "authorIdleLog", "othersEngaged", "ageLog"];
const FEATS = args.features && args.features !== "true" ? args.features.split(",") : ALL_FEATS.filter((f) => !String(args.drop || "").split(",").includes(f));
if (!FEATS.length) { console.error("no features selected"); process.exit(2); }
// z-normalise over all feature rows so weights are comparable.
const stats = FEATS.map((f) => { const v = pairs.flatMap((p) => [p.first[f], p.second[f]]); const m = v.reduce((a, b) => a + b, 0) / v.length; const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) || 1; return { f, m, sd }; });
const z = (row) => stats.map(({ f, m, sd }) => (row[f] - m) / sd);
// Time-ordered split: train on earlier overlap instants, test on the latest 25%.
const sorted = pairs.slice().sort((x, y) => x.T - y.T);
const cut = Math.floor(sorted.length * 0.75);
const train = sorted.slice(0, cut), test = sorted.slice(cut);
function fit(ds, iters = 4000, lr = 0.5, l2 = 0.01) {
  let w = new Array(FEATS.length).fill(0);
  const X = ds.map((p) => z(p.first).map((v, i) => v - z(p.second)[i]));
  for (let it = 0; it < iters; it++) {
    const g = new Array(FEATS.length).fill(0);
    for (const d of X) { const s = 1 / (1 + Math.exp(-(d.reduce((a, v, i) => a + v * w[i], 0)))); for (let i = 0; i < g.length; i++) g[i] += (s - 1) * d[i]; }
    for (let i = 0; i < w.length; i++) w[i] -= lr * (g[i] / X.length + l2 * w[i]);
  }
  return w;
}
const w = fit(train);
const scoreRow = (row, w_) => z(row).reduce((a, v, i) => a + v * w_[i], 0);
const concW = (ds, w_) => { let s = 0, n = 0; for (const p of ds) { const d = scoreRow(p.first, w_) - scoreRow(p.second, w_); if (d === 0) continue; n++; s += d > 0 ? 1 : 0; } return n ? s / n : 0; };

const report = {
  repo, user, days: DAYS, prs: prs.length, episodes: episodes.length, pairs: pairs.length, train: train.length, test: test.length,
  criteria: criteria.map(([name, r]) => ({ name, concordance: +r.c.toFixed(3), decided: r.n })),
  fit: { weights: Object.fromEntries(FEATS.map((f, i) => [f, +w[i].toFixed(3)])), trainConcordance: +concW(train, w).toFixed(3), testConcordance: +concW(test, w).toFixed(3) },
  elapsedSec: Math.round((Date.now() - t0) / 1000),
};
if (JSON_OUT) { console.log(JSON.stringify({ report, pairsSample: pairs.slice(0, 40).map((p) => ({ T: new Date(p.T).toISOString(), first: p.pa + "/" + p.first.reason, second: p.pb + "/" + p.second.reason })) }, null, 2)); process.exit(0); }
if (VERBOSE) for (const p of pairs.slice(0, 30)) log(`${new Date(p.T).toISOString().slice(0, 10)} first #${p.pa} (${p.first.reason}, +${p.first.increment} incr, size ${p.first.size})  over #${p.pb} (${p.second.reason}, +${p.second.increment}, size ${p.second.size})`);
console.log(`\nWaiting-on-me priority backtest — ${repo} @${user} — ${prs.length} PRs, ${episodes.length} episodes, ${pairs.length} overlapping pairs`);
console.log("criterion                                                         concordance  decided");
for (const c of report.criteria) console.log(c.name.padEnd(66) + (c.concordance * 100).toFixed(1).padStart(7) + "%   " + c.decided);
console.log("\nfitted logistic weights (z-scored; + = handle first):");
for (const [f, v] of Object.entries(report.fit.weights)) console.log("  " + f.padEnd(16) + (v >= 0 ? "+" : "") + v.toFixed(3));
console.log(`fitted model concordance: train ${report.fit.trainConcordance}, hold-out (latest 25% of time) ${report.fit.testConcordance}`);
console.log(`elapsed ${report.elapsedSec}s`);
