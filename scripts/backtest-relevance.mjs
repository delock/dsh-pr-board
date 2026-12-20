#!/usr/bin/env node
// Offline backtest for Inbox relevance ranking.
// ---------------------------------------------------------------
// Replays "what would the Inbox have looked like?" around each PR I ended up
// reviewing: for every reviewed PR e (a positive), the candidate pool is every
// PR created within ±window days of e, and the ranking history is restricted
// to PRs created before e (no peeking at the future). We then measure where
// the positives land under each strategy:
//   newest     createdAt desc — what the board does today
//   affinity   lib/relevance.js deterministic baseline (author affinity)
//   llm        optional: one model call per window through a running
//              pr-board host (POST /api/pr-board/relevance), which owns the
//              provider credentials. The host's web routes sit behind the
//              launch-token login, so pass the process token from the
//              `dsh web` entry URL (--token or DSH_LAUNCH_TOKEN); the script
//              exchanges it once for a session cookie, exactly like a browser.
//
// Usage:
//   node scripts/backtest-relevance.mjs --repo owner/name --user me [--k 20]
//        [--window 7] [--days 180] [--llm http://host:3080] [--interests "..."]
//        [--token <launch token>] [--json] [--verbose]
// Metrics: P@10 = mean share of the top 10 that are positives; hit@10 = share
// of windows with ≥1 positive in the top 10; MRR over the first positive;
// tgt% = median percentile rank of the target PR (lower is better).

import { execFile } from "node:child_process";
import { baselineRelevance, byRelevance } from "../lib/relevance.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith("--")) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : "true"]);
  return acc;
}, []));
const repo = args.repo, user = args.user;
if (!repo || !user) {
  console.error("usage: --repo owner/name --user login [--k 20] [--window 7] [--days 180] [--llm url] [--interests text] [--json] [--verbose]");
  process.exit(2);
}
const K = parseInt(args.k || "20", 10);
const WINDOW = parseInt(args.window || "7", 10);
const DAYS = parseInt(args.days || "180", 10);
const LLM = args.llm && args.llm !== "true" ? args.llm : "";
const TOKEN = (args.token && args.token !== "true" ? args.token : "") || process.env.DSH_LAUNCH_TOKEN || "";
const INTERESTS = args.interests && args.interests !== "true" ? args.interests : "";
const JSON_OUT = args.json === "true";
const VERBOSE = args.verbose === "true";

const FIELDS = "number,title,author,createdAt,updatedAt,state,closedAt,isDraft";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => { if (!JSON_OUT) console.error(...a); };
let lastSearch = 0;
async function search(qualifiers) {
  // ~1 search per 2.5s: well inside GitHub's ~30/min search quota.
  const wait = lastSearch + 2500 - Date.now();
  if (wait > 0) await sleep(wait);
  lastSearch = Date.now();
  return new Promise((resolve, reject) => {
    execFile("gh", ["search", "prs", "--repo", repo, ...qualifiers, "--limit", "100", "--json", FIELDS], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error("gh search failed: " + String(stderr || err.message).split("\n")[0]));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error("gh search output not JSON")); }
    });
  });
}
const day = (iso) => new Date(iso);
const fmt = (d) => d.toISOString().slice(0, 10);
const login = (p) => (p.author && p.author.login) || "";

let cookie = "";
async function connect(baseUrl, token) {
  const r = await fetch(baseUrl.replace(/\/$/, "") + "/?token=" + encodeURIComponent(token), { redirect: "manual" });
  const set = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  cookie = set.map((c) => c.split(";")[0]).join("; ");
  if (!cookie) throw new Error("launch token exchange failed (" + r.status + ") — no session cookie");
}

async function llmRank(baseUrl, history, inbox) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 90000);
  try {
    const r = await fetch(baseUrl.replace(/\/$/, "") + "/api/pr-board/relevance", {
      method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, signal: ac.signal,
      body: JSON.stringify({ history: history.map((h) => ({ number: h.number, title: h.title, author: login(h), updatedAt: h.updatedAt, state: h.state })), inbox: inbox.map((c) => ({ number: c.number, title: c.title, author: login(c), when: c.createdAt, isDraft: !!c.isDraft })), interests: INTERESTS }),
    });
    const v = await r.json();
    if (!v || !v.ok) throw new Error((v && v.error) || "ranking failed");
    return new Map((v.ranking || []).map((e) => [e.n, { s: e.s, w: e.w }]));
  } finally { clearTimeout(t); }
}

function evaluate(cands, positives, order) {
  const posSet = new Set(positives);
  const top = order.slice(0, 10);
  const p10 = top.filter((c) => posSet.has(c.number)).length / Math.max(1, Math.min(10, order.length));
  const hit = top.some((c) => posSet.has(c.number)) ? 1 : 0;
  const firstIdx = order.findIndex((c) => posSet.has(c.number));
  const mrr = firstIdx < 0 ? 0 : 1 / (firstIdx + 1);
  return { p10, hit, mrr };
}

const t0 = Date.now();
if (LLM) {
  if (!TOKEN) { console.error("--llm needs --token <launch token> (or DSH_LAUNCH_TOKEN): copy it from the dsh web entry URL, http://host:3080/?token=…"); process.exit(2); }
  await connect(LLM, TOKEN);
  log("connected to the board host for model ranking");
}
const reviewed = (await search([`reviewed-by:${user}`, "--sort", "created"]))
  .filter((p) => login(p) !== user && Date.now() - day(p.createdAt).getTime() < DAYS * 86400000)
  .sort((a, b) => day(a.createdAt) - day(b.createdAt));
const commented = await search([`commenter:${user}`, "--sort", "created"]).catch(() => []);
if (!reviewed.length) { console.error(`no reviewed PRs by ${user} in ${repo} within ${DAYS} days`); process.exit(1); }
const targets = reviewed.slice(-K);
const reviewedSet = new Set(reviewed.map((p) => p.number));
log(`repo ${repo} · ${reviewed.length} reviewed PRs in ${DAYS}d · replaying the last ${targets.length} · window ±${WINDOW}d`);

// blend = mean of heuristic and model scores; max = the larger of the two.
const strategies = ["newest", "affinity", ...(LLM ? ["llm", "blend", "max"] : [])];
const sums = Object.fromEntries(strategies.map((s) => [s, { p10: 0, hit: 0, mrr: 0, pct: [] }]));
const rows = [];
let coldAffinity = 0, coldLLM = 0;
for (const e of targets) {
  const created = day(e.createdAt);
  const from = fmt(new Date(created.getTime() - WINDOW * 86400000));
  const to = fmt(new Date(created.getTime() + WINDOW * 86400000));
  const pool = (await search(["--created", `${from}..${to}`])).filter((p) => login(p) !== user);
  // History: PRs I reviewed that already existed when e was created.
  const history = [...reviewed, ...commented.filter((p) => !reviewedSet.has(p.number))]
    .filter((p) => day(p.createdAt) < created);
  // Positives: everything in the pool I eventually reviewed (e plus any peer).
  const positives = pool.filter((p) => reviewedSet.has(p.number)).map((p) => p.number);
  if (!positives.length) continue;
  const cards = pool.map((p) => ({ number: p.number, title: p.title, author: login(p), when: p.createdAt, whenTs: day(p.createdAt).getTime(), isDraft: !!p.isDraft }));
  const orders = {};
  orders.newest = cards.slice().sort((a, b) => b.whenTs - a.whenTs);
  const aff = cards.map((c) => ({ ...c }));
  baselineRelevance(aff, history, user, created.getTime());
  if (!aff.some((c) => c.relevance)) coldAffinity++;
  orders.affinity = aff.slice().sort(byRelevance());
  let ranking = null;
  if (LLM) {
    const llm = cards.map((c) => ({ ...c }));
    try { ranking = await llmRank(LLM, history, cards); } catch (err) { log("  llm error:", err.message); }
    if (!ranking) coldLLM++;
    for (const c of llm) { const r = ranking && ranking.get(c.number); c.relevance = { score: r ? r.s : (aff.find((x) => x.number === c.number).relevance || { score: 0 }).score, why: r ? r.w : "" }; }
    orders.llm = llm.slice().sort(byRelevance());
    const baseOf = (n) => { const x = aff.find((c) => c.number === n).relevance; return x ? x.score : 0; };
    const mix = (f) => llm.map((c) => ({ ...c, relevance: { score: f(baseOf(c.number), c.relevance.score) } })).sort(byRelevance());
    orders.blend = mix((a, l) => 0.5 * a + 0.5 * l);
    orders.max = mix((a, l) => Math.max(a, l));
  }
  const row = { target: e.number, title: e.title.slice(0, 60), pool: cards.length, positives: positives.length, history: history.length };
  for (const s of strategies) {
    const m = evaluate(cards, positives, orders[s]);
    sums[s].p10 += m.p10; sums[s].hit += m.hit; sums[s].mrr += m.mrr;
    const idx = orders[s].findIndex((c) => c.number === e.number);
    const pct = idx < 0 ? 1 : (idx + 1) / orders[s].length;
    sums[s].pct.push(pct);
    row[s] = `#${idx + 1}/${orders[s].length} p10=${(m.p10 * 100).toFixed(0)}%`;
    if (s === "llm" && ranking && ranking.get(e.number)) row.llmWhy = ranking.get(e.number).w;
  }
  rows.push(row);
  if (VERBOSE) log(JSON.stringify(row));
}
const n = rows.length;
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const report = { repo, user, windows: n, k: K, window: WINDOW, elapsedSec: Math.round((Date.now() - t0) / 1000), strategies: {} };
for (const s of strategies) {
  report.strategies[s] = { p10: +(sums[s].p10 / n).toFixed(3), hit10: +(sums[s].hit / n).toFixed(2), mrr: +(sums[s].mrr / n).toFixed(3), tgtPctMedian: +med(sums[s].pct).toFixed(3) };
}
report.cold = { affinity: coldAffinity, llm: LLM ? coldLLM : null };
if (JSON_OUT) { console.log(JSON.stringify({ report, rows }, null, 2)); process.exit(0); }
log("");
console.log(`\nInbox relevance backtest — ${repo} @${user} — ${n} windows (pool = PRs created ±${WINDOW}d around each reviewed PR)`);
console.log("strategy   P@10   hit@10   MRR    target percentile (median)");
for (const s of strategies) {
  const r = report.strategies[s];
  console.log(`${s.padEnd(10)} ${(r.p10 * 100).toFixed(0).padStart(3)}%   ${(r.hit10 * 100).toFixed(0).padStart(3)}%    ${r.mrr.toFixed(3)}  ${(r.tgtPctMedian * 100).toFixed(0).padStart(3)}%`);
}
if (LLM) console.log(`windows without a model answer: ${coldLLM}/${n}`);
console.log(`windows with no affinity signal (cold): ${coldAffinity}/${n}`);
console.log(`elapsed ${report.elapsedSec}s`);
