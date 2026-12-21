// dsh-pr-board — maintainer PR review queue board for DeepSeek Harness
// ---------------------------------------------------------------
// State machine (for open PRs I'm involved in or requested on):
//   waiting_me     my move: review requested with no substantive word from me yet /
//                  author pushed or replied after my last action / new commits after my approval
//   waiting_author author's move: I (or another maintainer) requested changes or left a
//                  substantive comment and the author has been quiet since; approved but
//                  draft/conflicting. Trivial comments (emoji-only, "+1", "thanks") hold no
//                  place in the turnstile — see substantial().
//   ready_merge    ready: reviewDecision=APPROVED, mergeable, not draft
//   merged         done: recently merged
//   inbox          new & unclaimed: open PRs I never touched, one click adds me as reviewer
//                  (cards carry an optional `relevance` score: heuristic author
//                  affinity + a cached, non-blocking model re-rank, see lib/relevance.js)
// Data: host-side execFile gh (search + batched GraphQL). Searches run through
// a serial paced lane (one every 8.5s ≈ a quarter of GitHub's ~30/min search
// quota) and refresh cycles roll: a request that lands mid-cycle serves the
// last completed snapshot while the unfinished searches keep draining.
// Client: client/client.js — a first-class client plugin (module-loader bundle)
// with sidebar widget (counters) + fullscreen board (5 columns) + polling +
// transition toasts + click-a-card-to-open-or-start-the-review-session.
// Repo & username are not hardcoded: configure via Settings in the board header on first use,
// blank username falls back to the gh login account. Config is synced host-side
// (~/.dsh/pr-board.config.json) so every device hitting this web UI shares it;
// only the poll interval stays per-browser.

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { baselineRelevance, buildRerankPrompt, parseLlmRanking, mergeRerank, rerankHash, RERANK_TTL_MS, RERANK_TIMEOUT_MS, RERANK_MAX_TOKENS } from "./lib/relevance.js";
import { priorityScore, linesSince } from "./lib/priority.js";

export const name = "pr-board";
export const inject = ["webServer"];

// ---------------------------------------------------------------- host: gh execution

const GH_BIN = "gh";
const SEARCH_FIELDS = "number,title,url,author,createdAt,updatedAt,closedAt,state,isDraft";
// `gh search issues --json` rejects PR-only fields like isDraft.
const ISSUE_SEARCH_FIELDS = "number,title,url,author,createdAt,updatedAt,closedAt,state";
// Inbox candidate pool: the newest OPEN PRs fetched for triage, from which the
// client-side draft/author/keyword filters narrow. GitHub's search API serves
// 100 per page, so 100 is exactly ONE search request — the same single request
// the old 40-item pool cost, i.e. a deeper triage pool is free. (200 was
// measured at two requests; not worth a second one.) Inbox cards need no
// GraphQL detail calls, so the pool depth adds no GraphQL load either.
const INBOX_POOL = 100;

const GH_SETUP_HINT =
  "GitHub CLI (gh) not found on the DSH host. Install it from https://cli.github.com/ " +
  "and run `gh auth login`, then restart the web profile.";

// gh spawns fail with ENOENT when the binary is missing, and a genuinely
// unauthenticated gh surfaces as the CLI's own "gh auth login" onboarding
// hint in stderr. Everything else auth-FLAVOURED — proxy 401/407 (the word
// "Unauthorized" merely contains the letters "auth"), TLS, socket, timeout
// and 5xx blips — is transient and self-heals on the next poll; reporting
// those as "not authenticated" turned recoverable proxy hiccups into false
// auth alarms.
function ghError(r) {
  const raw = ((r.stderr || r.error) + "\n").split("\n")[0];
  if (/ENOENT/.test(r.error || "")) return GH_SETUP_HINT;
  if (/rate limit|secondary rate/i.test(raw)) {
    return "GitHub API rate limit hit (search allows ~30 requests/min). The board keeps showing the last good data — retry in a minute.";
  }
  // The CLI's own onboarding / re-auth instruction: the only persistent
  // "logged out" — it never heals by itself.
  if (/gh auth (login|refresh)/i.test(raw)) {
    return "GitHub CLI is not authenticated. Run `gh auth login` on the DSH host, then reload this page.";
  }
  // GitHub's canonical rejected-token body: persistent until the token is
  // fixed — point at gh auth status instead of promising a retry.
  if (/bad credentials/i.test(raw)) {
    return "GitHub rejected the token (Bad credentials). Run `gh auth status` on the DSH host to check the account.";
  }
  // Auth-adjacent but upstream-shaped: proxy 401/407, timeouts, connection
  // resets, TLS, 5xx, and silently-killed gh spawns. Transient — the board
  // keeps the last good data and retries on the next poll.
  if (/auth|login|credential|proxy|unauthorized|\b40[17]\b|http 5\d\d|\b5\d\d\b|timeout|timed out|connection|socket|tls|certificate|command failed/i.test(raw)) {
    return "Transient gh failure (proxy/network/GitHub API) — keeping the last good data, retrying next poll [" + raw.slice(0, 140) + "]";
  }
  return raw;
}

function gh(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(GH_BIN, args, { timeout: timeoutMs || 45000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err ? String(err.message) : "" });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Serial, paced search lane. GitHub search allows ~30 requests/min per
// account; we run at half that (one search every 4s = 15/min) — fast enough
// that a full multi-repo cycle completes in a couple of minutes, while steady
// serial traffic stays clear of the secondary (abuse) limits that concurrent
// bursts trigger. Every gh search — the per-repo PR
// and issue pools plus the repo-less "mine" searches — funnels through this
// global FIFO; gh GraphQL/REST detail calls draw from different quotas and
// stay outside the lane.
const SEARCH_SPACING_MS = 4000;
let searchLane = Promise.resolve();
let lastSearchStart = 0;

// Per-key search progress for in-flight cycles, so cold starts can render a
// real "3/9 searches" indicator per repo instead of a bare error. Every
// pacedSearch call happens synchronously inside collect()'s prologue (the
// Promise.all enqueues all searches before yielding), so each enqueued search
// can be attributed to the cycle that enqueued it via `progressKey`.
const progressReg = new Map(); // key -> { done, total }
let progressKey = null;

function pacedSearch(args, timeoutMs) {
  const key = progressKey;
  const run = async () => {
    const wait = lastSearchStart + SEARCH_SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastSearchStart = Date.now();
    return gh(args, timeoutMs);
  };
  const result = searchLane.then(run, run);
  searchLane = result.then(() => {}, () => {});
  if (key) {
    const p = progressReg.get(key);
    if (p) {
      p.total++;
      result.then(() => { p.done++; }, () => { p.done++; });
    }
  }
  return result;
}

async function ghSearch(repo, qualifiers, extraArgs) {
  const args = ["search", "prs", "--repo", repo, ...qualifiers, ...extraArgs, "--json", SEARCH_FIELDS];
  const r = await pacedSearch(args);
  if (!r.ok) throw new Error(ghError(r));
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    throw new Error("failed to parse gh search output");
  }
}

// Repo-less PR search (the "mine" view searches every repo I authored in,
// then collectMine scopes the results back to the watch list).
async function ghSearchAllPrs(qualifiers, extraArgs) {
  const args = ["search", "prs", ...qualifiers, ...extraArgs, "--json", SEARCH_FIELDS];
  const r = await pacedSearch(args);
  if (!r.ok) throw new Error(ghError(r));
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    throw new Error("failed to parse gh search output");
  }
}

// Issue search: `gh search issues` also returns PRs unless `is:issue` pins it.
async function ghSearchIssues(repo, qualifiers, extraArgs) {
  const args = ["search", "issues", "--repo", repo, "is:issue", ...qualifiers, ...extraArgs, "--json", ISSUE_SEARCH_FIELDS];
  const r = await pacedSearch(args);
  if (!r.ok) throw new Error(ghError(r));
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    throw new Error("failed to parse gh search output");
  }
}

// GraphQL batch fetch per-PR decision details (aliased chunks of up to 25)
async function ghDetails(owner, name, numbers) {
  return ghAliasedDetails(owner, name, numbers, "pullRequest", DETAIL_FIELDS);
}

async function ghIssueDetails(owner, name, numbers) {
  return ghAliasedDetails(owner, name, numbers, "issue", ISSUE_FIELDS);
}

async function ghAliasedDetails(owner, name, numbers, field, fields) {
  const out = [];
  out.failedNumbers = [];
  out.warnings = [];
  const queryChunk = async (chunk, retry) => {
    const alias = chunk.map((n, j) => `p${j}: ${field}(number:${n}){` + fields + "}").join("\n");
    const query = "query($o:String!,$n:String!){repository(owner:$o,name:$n){" + alias + "}}";
    const r = await gh(["api", "graphql", "-f", `query=${query}`, "-F", `o=${owner}`, "-F", `n=${name}`], 60000);
    let data;
    try { data = JSON.parse(r.stdout); } catch (e) {
      throw new Error(r.ok ? "failed to parse graphql output" : "graphql failed: " + ghError(r));
    }
    const errors = Array.isArray(data.errors) ? data.errors : [];
    const repo = data.data && data.data.repository;
    // gh exits nonzero even when GitHub returned usable data alongside an
    // INTERNAL error in one alias (e.g. a broken review node). One an alias
    // cannot be classified from the partial timeline — except when the damage
    // is a single unreadable review node (see below) — so retry it once, then
    // fail closed and let the previous classification survive as stale.
    const affected = new Map();
    for (const e of errors) {
      const path = e.path;
      const match = Array.isArray(path) && path[0] === "repository" && /^p(\d+)$/.exec(path[1]);
      if (!match || Number(match[1]) >= chunk.length) throw new Error("graphql error: " + JSON.stringify(errors).slice(0, 300));
      const j = Number(match[1]);
      if (!affected.has(j)) affected.set(j, []);
      affected.get(j).push(e);
    }
    if (!repo || (!r.ok && !errors.length)) throw new Error("graphql failed: " + ghError(r));
    for (let j = 0; j < chunk.length; j++) {
      if (!affected.has(j) && repo["p" + j]) { out.push(repo["p" + j]); continue; }
      const aliasErrors = affected.get(j) || [];
      if (aliasErrors.length && retry && aliasErrors.every((e) => e.type === "INTERNAL")) {
        // Retry only the affected PR once: don't repeat the entire batch or
        // create an unbounded loop for a persistent upstream node failure.
        try { await queryChunk([chunk[j]], false); continue; } catch (e) {
          out.warnings.push(String(e.message || e));
        }
      }
      // GitHub can return the PR intact while one of its review nodes is null
      // and erroring — typically a review whose author account was deleted, so
      // the review can never be serialized again (REST fails too). Marking the
      // whole PR failed hides it from the board entirely; instead keep the
      // alias, drop the null node, and flag the card so the user knows part of
      // the review timeline was unreadable. Deliberately narrow: every error
      // must be an INTERNAL review-node error and a null review node must be
      // visibly present — anything else still fails closed.
      const node = repo["p" + j];
      const reviewOnly = aliasErrors.length && aliasErrors.every((e) => e.type === "INTERNAL" && isReviewNodeError(e));
      const visibleNulls = !!(node && node.reviews && Array.isArray(node.reviews.nodes) && node.reviews.nodes.some((n) => !n));
      if (reviewOnly && visibleNulls) {
        node.reviews.nodes = node.reviews.nodes.filter(Boolean);
        node.partialReviews = true;
        out.push(node);
        out.warnings.push(`${field} #${chunk[j]} classified with ${aliasErrors.length} unreadable review node(s) — partial review data`);
        continue;
      }
      out.failedNumbers.push(chunk[j]);
      out.warnings.push(`${field} #${chunk[j]} details unavailable` + (aliasErrors.length ? ": " + aliasErrors[0].message : ""));
    }
  };
  for (let i = 0; i < numbers.length; i += 25) {
    const chunk = numbers.slice(i, i + 25);
    try { await queryChunk(chunk, true); } catch (e) {
      out.failedNumbers.push(...chunk);
      out.warnings.push(String(e.message || e));
    }
  }
  return out;
}

// True when a GraphQL error is confined to a PullRequest.reviews connection
// (path "repository.pN.reviews..."), as opposed to the PR node itself.
function isReviewNodeError(e) {
  const p = e && e.path;
  return Array.isArray(p) && p[0] === "repository" && /^p\d+$/.test(String(p[1])) && p[2] === "reviews";
}

function detailWarning(...lists) {
  const warnings = lists.flatMap((list) => list.warnings || []);
  return warnings.length ? "Partial update — " + [...new Set(warnings)].join("; ").slice(0, 600) : "";
}

const DETAIL_FIELDS = [
  "number title url state isDraft",
  "author { login }",
  "createdAt updatedAt",
  // PR size stats: native scalar fields on PullRequest — they ride the same
  // batched query, so zero extra requests. Inbox cards come from the search
  // API (no such fields) and simply omit them client-side.
  "changedFiles additions deletions",
  "reviewDecision mergeable isInMergeQueue mergeStateStatus autoMergeRequest { enabledAt }",
  "commits(last:1) { nodes { commit { committedDate statusCheckRollup { state } } } }",
  // Recent commit sizes ride the same batched query (25 PRs × 8 commits is
  // far inside GitHub's node budget): they measure how much was pushed since
  // my last review, i.e. what it takes to clear the item (lib/priority.js).
  "commitSizes: commits(last:8) { nodes { commit { committedDate additions deletions } } }",
  "reviews(last:8) { nodes { author { login } state submittedAt comments(last:5) { nodes { author { login } createdAt body } } } }",
  "comments(last:8) { nodes { author { login } createdAt body } }",
].join("\n");

const ISSUE_FIELDS = [
  "number title url state",
  "author { login }",
  "createdAt updatedAt",
  "assignees(first:10) { nodes { login } }",
  "comments(last:10) { nodes { author { login } createdAt body } }",
].join("\n");

// Author responsiveness enrichment (Scheme A): batched GraphQL lookup of
// 30-day contribution calendar + Busy/OOO status for unique non-bot authors
// on involved PR/issue columns. Cached per login (45 min TTL) and deduplicated
// across concurrent repo refreshes; failures degrade silently without warning
// or blocking the board.
const AUTHOR_FIELDS = [
  "login",
  "status { emoji message indicatesLimitedAvailability expiresAt }",
  "contributionsCollection(from:$from,to:$to) {",
  "  restrictedContributionsCount latestRestrictedContributionDate",
  "  contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }",
  "}",
].join("\n");

const authorCache = new Map(); // loginLower -> { at, data: summary | null }
const authorInFlight = new Map(); // loginLower -> Promise<summary | null>
const AUTHOR_TTL_MS = 45 * 60 * 1000;
const AUTHOR_CHUNK = 6;
const AUTHOR_WINDOW_DAYS = 30;
const AUTHOR_CACHE_CAP = 500;

function daysSinceDate(isoDate, nowMs) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);
  const diff = Math.round((Date.parse(todayIso + "T00:00:00Z") - Date.parse(isoDate + "T00:00:00Z")) / 86400000);
  return Number.isFinite(diff) ? Math.max(0, diff) : null;
}

function summarizeAuthorProfile(user, nowMs) {
  const cc = user && user.contributionsCollection;
  const weeks = (cc && cc.contributionCalendar && Array.isArray(cc.contributionCalendar.weeks))
    ? cc.contributionCalendar.weeks : [];
  const days = [];
  for (const w of weeks) {
    for (const d of (w && Array.isArray(w.contributionDays) ? w.contributionDays : [])) {
      if (d && typeof d.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.date)) {
        days.push({ date: d.date, count: Math.max(0, Number(d.contributionCount) || 0) });
      }
    }
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const w30 = days.slice(-AUTHOR_WINDOW_DAYS);
  const w14 = days.slice(-14);
  const w7 = days.slice(-7);
  const activeDays30 = w30.filter((d) => d.count > 0).length;
  const activeDays14 = w14.filter((d) => d.count > 0).length;
  const activeDays7 = w7.filter((d) => d.count > 0).length;
  const total30 = cc && cc.contributionCalendar && typeof cc.contributionCalendar.totalContributions === "number"
    ? cc.contributionCalendar.totalContributions
    : w30.reduce((s, d) => s + d.count, 0);
  let lastCalDate = "";
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].count > 0) { lastCalDate = days[i].date; break; }
  }
  const lastRestricted = cc && typeof cc.latestRestrictedContributionDate === "string"
    ? cc.latestRestrictedContributionDate.slice(0, 10) : "";
  const lastActiveDate = lastCalDate && lastRestricted
    ? (lastRestricted > lastCalDate ? lastRestricted : lastCalDate)
    : (lastCalDate || lastRestricted);
  let status = null;
  const st = user && user.status;
  if (st && (!st.expiresAt || !ts(st.expiresAt) || ts(st.expiresAt) > nowMs)) {
    const busy = !!st.indicatesLimitedAvailability;
    const message = String(st.message || "").trim().slice(0, 80);
    const emoji = String(st.emoji || "").trim().slice(0, 32);
    if (busy || message || emoji) status = { busy, message, emoji, expiresAt: st.expiresAt || "" };
  }
  return {
    lastActiveDate,
    activeDays7,
    activeDays14,
    activeDays30,
    total30,
    hasPrivate: !!(cc && cc.restrictedContributionsCount > 0),
    status,
  };
}

function pruneAuthorCache(nowMs) {
  if (authorCache.size <= AUTHOR_CACHE_CAP) return;
  for (const [k, v] of authorCache) {
    if (nowMs - v.at >= AUTHOR_TTL_MS) authorCache.delete(k);
  }
  if (authorCache.size <= AUTHOR_CACHE_CAP) return;
  const oldest = [...authorCache.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [k] of oldest.slice(0, authorCache.size - AUTHOR_CACHE_CAP)) authorCache.delete(k);
}

async function ghAuthorActivities(logins) {
  const out = new Map();
  const seen = new Set();
  const pending = [];
  const missing = [];
  const nowMs = Date.now();
  for (const raw of logins || []) {
    const login = String(raw || "").trim();
    if (!login || isBot(login) || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) continue;
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = authorCache.get(key);
    if (hit && nowMs - hit.at < AUTHOR_TTL_MS) { out.set(key, hit.data); continue; }
    const inflight = authorInFlight.get(key);
    if (inflight) { pending.push([key, inflight]); continue; }
    missing.push({ key, login });
  }
  if (missing.length) {
    // Register single-flight promises synchronously before any await so
    // concurrent repo cycles share one GraphQL fetch per author.
    const deferred = new Map();
    for (const u of missing) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      deferred.set(u.key, { resolve, settled: false });
      authorInFlight.set(u.key, promise);
    }
    const settle = (key, val) => {
      const d = deferred.get(key);
      if (d && !d.settled) { d.settled = true; d.resolve(val); }
      authorInFlight.delete(key);
    };
    const fetchNow = Date.now();
    const from = new Date(fetchNow - AUTHOR_WINDOW_DAYS * 86400 * 1000).toISOString();
    const to = new Date(fetchNow).toISOString();
    for (let i = 0; i < missing.length; i += AUTHOR_CHUNK) {
      const chunk = missing.slice(i, i + AUTHOR_CHUNK);
      try {
        const varDecls = ["$from:DateTime!", "$to:DateTime!", ...chunk.map((_, j) => `$u${j}:String!`)].join(",");
        const aliases = chunk.map((_, j) => `u${j}: user(login:$u${j}){\n${AUTHOR_FIELDS}\n}`).join("\n");
        const query = `query(${varDecls}){\n${aliases}\n}`;
        const args = ["api", "graphql", "-f", `query=${query}`, "-F", `from=${from}`, "-F", `to=${to}`];
        for (let j = 0; j < chunk.length; j++) args.push("-F", `u${j}=${chunk[j].login}`);
        const r = await gh(args, 25000);
        let data = null;
        try { data = JSON.parse(r.stdout); } catch (e) { data = null; }
        const root = data && data.data;
        const errors = Array.isArray(data && data.errors) ? data.errors : [];
        const notFound = new Set();
        for (const e of errors) {
          const p = e && e.path;
          const m = e && e.type === "NOT_FOUND" && Array.isArray(p) && p.length === 1 && /^u(\d+)$/.exec(String(p[0]));
          if (m) notFound.add(Number(m[1]));
        }
        if (root && typeof root === "object") {
          for (let j = 0; j < chunk.length; j++) {
            const node = root["u" + j];
            if (node && node.contributionsCollection) {
              const summary = summarizeAuthorProfile(node, fetchNow);
              authorCache.set(chunk[j].key, { at: fetchNow, data: summary });
              out.set(chunk[j].key, summary);
              settle(chunk[j].key, summary);
            } else if (notFound.has(j)) {
              authorCache.set(chunk[j].key, { at: fetchNow, data: null });
              out.set(chunk[j].key, null);
              settle(chunk[j].key, null);
            } else {
              settle(chunk[j].key, null);
            }
          }
        }
      } catch (e) {
        // Silent degradation: never fail or warn on the PR board over optional author metadata.
      } finally {
        for (const u of chunk) settle(u.key, null);
      }
    }
    pruneAuthorCache(fetchNow);
  }
  for (const [key, promise] of pending) {
    try { out.set(key, await promise); } catch (e) { out.set(key, null); }
  }
  return out;
}

// ---------------------------------------------------------------- host: state machine

function ts(v) {
  return v ? Date.parse(v) : 0;
}

function isBot(login) {
  return !login || /\[bot\]$/i.test(login) || login === "github-actions";
}

// A comment only counts as a move in the turnstile if it says something.
// Emoji-only, "+1"-style acknowledgements carry no question and expect no
// follow-up, so they hold no place on either side. (GitHub reactions are a
// separate GraphQL connection we never fetch — they were never actions.)
// Formal review submissions always count: submitting one is an intentional act.
function substantial(body) {
  const t = String(body || "")
    .replace(/<!--[\s\S]*?-->/g, "") // hidden HTML comments carry no content
    .trim();
  if (!t) return false;
  if (/^[\p{Extended_Pictographic}\p{P}\p{S}\s]+$/u.test(t)) return false; // emoji/punctuation only
  if (/^(thanks?|ty|nice|lgtm|ok|okay|ack|np|done|fixed|ping|bump)[\s.!]*$/i.test(t)) return false;
  return true;
}

// Classify one PR. requestedSet = PR numbers where my review is requested.
function classify(pr, me, requestedSet) {
  const author = (pr.author && pr.author.login) || "";
  if (author === me) return "mine";

  const reviews = (pr.reviews && pr.reviews.nodes) || [];
  const comments = (pr.comments && pr.comments.nodes) || [];
  const lastCommit = ts(pr.commits && pr.commits.nodes && pr.commits.nodes[0] && pr.commits.nodes[0].commit && pr.commits.nodes[0].commit.committedDate);

  // My last action (review / substantive issue comment / substantive reply
  // inside a review thread). A DISMISSED review is a revoked position, not a
  // standing one: it doesn't hold the ball (the re-request rule below pulls
  // such PRs back to me unless I commented after the dismissal).
  let myLastAction = 0;
  let myLastReview = null;
  let myLastCommentTs = 0;
  for (const rv of reviews) {
    if (rv.author && rv.author.login === me) {
      if (rv.state !== "DISMISSED") myLastAction = Math.max(myLastAction, ts(rv.submittedAt));
      if (!myLastReview || ts(rv.submittedAt) > ts(myLastReview.submittedAt)) myLastReview = rv;
    }
    for (const rc of (rv.comments && rv.comments.nodes) || []) {
      if (rc.author && rc.author.login === me && substantial(rc.body)) {
        myLastAction = Math.max(myLastAction, ts(rc.createdAt));
        myLastCommentTs = Math.max(myLastCommentTs, ts(rc.createdAt));
      }
    }
  }
  for (const c of comments) {
    if (c.author && c.author.login === me && substantial(c.body)) {
      myLastAction = Math.max(myLastAction, ts(c.createdAt));
      myLastCommentTs = Math.max(myLastCommentTs, ts(c.createdAt));
    }
  }

  // Author's last activity (push / substantive comment / review / substantive
  // reply inside a review thread). Their emoji-only "+1" is not a follow-up.
  let authorLast = lastCommit;
  for (const c of comments) {
    if (c.author && c.author.login === author && substantial(c.body)) authorLast = Math.max(authorLast, ts(c.createdAt));
  }
  for (const rv of reviews) {
    if (rv.author && rv.author.login === author) authorLast = Math.max(authorLast, ts(rv.submittedAt));
    for (const rc of (rv.comments && rv.comments.nodes) || []) {
      if (rc.author && rc.author.login === author && substantial(rc.body)) authorLast = Math.max(authorLast, ts(rc.createdAt));
    }
  }

  // Any other maintainer's CHANGES_REQUESTED newer than my last review
  let otherChangeRequest = false;
  for (const rv of reviews) {
    const who = rv.author && rv.author.login;
    if (rv.state === "CHANGES_REQUESTED" && !isBot(who) && who !== me && who !== author) {
      if (!myLastReview || ts(rv.submittedAt) > ts(myLastReview.submittedAt)) otherChangeRequest = true;
    }
  }

  const requested = requestedSet.has(pr.number);
  const approved = pr.reviewDecision === "APPROVED";
  const myApproved = myLastReview && myLastReview.state === "APPROVED" ? ts(myLastReview.submittedAt) : 0;
  const commitsAfterMyApproval = myApproved && lastCommit > myApproved;

  // Merge queue: the merge machinery has taken over — but "taken over" splits
  // by CI state. Checks not STARTED (EXPECTED/absent) usually means a human
  // gate — in approval-gated workflows, mine: the queue is stalled until I
  // let the tests run, which is exactly a waiting-on-me. Checks RUNNING
  // (PENDING) or green is nobody's move; checks failed mid-queue get the PR
  // kicked out, and the fix is the author's.
  if (pr.isInMergeQueue) {
    const lastCommitNode = pr.commits && pr.commits.nodes && pr.commits.nodes[0] && pr.commits.nodes[0].commit;
    const ci = (lastCommitNode && lastCommitNode.statusCheckRollup && lastCommitNode.statusCheckRollup.state) || "";
    if (ci === "FAILURE" || ci === "ERROR") return { state: "waiting_author", reason: "queue-checks-failed" };
    if (ci === "EXPECTED" || ci === "") return { state: "waiting_me", reason: "queue-checks-awaiting" };
    return { state: "ready_merge", reason: "merge-queue" };
  }

  // Auto-merge: a standing promise to merge once requirements are met. When
  // something human-fixable blocks it (failing checks = BLOCKED, out-of-date
  // branch = BEHIND, conflicts = DIRTY) the fix is the author's job; while the
  // requirements are merely pending (UNKNOWN) or already green (CLEAN) nobody
  // has a move — the promise will complete itself. NOTE: the boolean field was
  // removed from the schema — on open PRs a non-null autoMergeRequest with an
  // enabledAt timestamp IS the armed signal (verified by introspection).
  if (pr.autoMergeRequest && pr.autoMergeRequest.enabledAt) {
    const blocked = pr.mergeStateStatus === "BLOCKED" || pr.mergeStateStatus === "BEHIND" || pr.mergeStateStatus === "DIRTY";
    return blocked
      ? { state: "waiting_author", reason: "auto-merge-blocked" }
      : { state: "ready_merge", reason: "auto-merge" };
  }

  if (approved && !commitsAfterMyApproval) {
    if (pr.isDraft) return { state: "waiting_author", reason: "draft" };
    if (pr.mergeable === "CONFLICTING") return { state: "waiting_author", reason: "conflict" };
    return { state: "ready_merge", reason: "approved" };
  }
  // my move
  if (commitsAfterMyApproval) return { state: "waiting_me", reason: "new-commits-after-approve" };
  if (myLastAction && authorLast > myLastAction) return { state: "waiting_me", reason: "author-responded" };
  // A pending review request only pulls the PR back to me when I've had no
  // substantive word on it. My own comment (question, change request in prose,
  // answer) is the last word — the follow-up is the author's, request or not.
  const dismissed = myLastReview && myLastReview.state === "DISMISSED";
  const commentHold = myLastCommentTs > 0 && (!myLastReview || dismissed || myLastCommentTs > ts(myLastReview.submittedAt));
  if (requested && !commentHold && (!myLastReview || dismissed)) {
    return { state: "waiting_me", reason: myLastReview ? "re-request" : "review-requested" };
  }
  // author's move
  if (myLastReview && myLastReview.state === "CHANGES_REQUESTED") return { state: "waiting_author", reason: "changes-requested" };
  if (otherChangeRequest || pr.reviewDecision === "CHANGES_REQUESTED") return { state: "waiting_author", reason: "changes-requested-other" };
  if (myLastAction) return { state: "waiting_author", reason: "awaiting-author" };
  return "other";
}

// Support-queue state machine for issues: no review machinery, the turnstile
// is the comment timeline. Only the REPORTER's replies pull the thread back to
// "waiting on me" — third-party comments don't (they may be answering, not
// asking me); assigned/mentioned threads with no word from me yet are mine.
function classifyIssue(d, me, assignedSet, mentionedSet) {
  const comments = (d.comments && d.comments.nodes) || [];
  let myLast = 0, reporterLast = 0;
  for (const c of comments) {
    const who = c.author && c.author.login;
    const t = ts(c.createdAt);
    if (!substantial(c.body)) continue; // emoji-only / "+1" replies move nothing
    if (who === me) myLast = Math.max(myLast, t);
    else if (who === ((d.author && d.author.login) || "") && !isBot(who)) reporterLast = Math.max(reporterLast, t);
  }
  const assigned = assignedSet.has(d.number);
  const mentioned = mentionedSet.has(d.number);
  if (reporterLast > myLast) return { state: "waiting_me", reason: "replied", whenTs: reporterLast };
  if (myLast > 0) return { state: "waiting_reporter", reason: "awaiting-reporter", whenTs: myLast };
  if (assigned) return { state: "waiting_me", reason: "assigned", whenTs: ts(d.createdAt) };
  if (mentioned) return { state: "waiting_me", reason: "mentioned", whenTs: ts(d.createdAt) };
  return "other"; // commented-only thread with nothing new — not shown
}

// State machine for PRs I AUTHORED (the developer half of the board). The
// turnstile mirrors the maintainer view: a reviewer's change request, a red
// CI, conflicts or an unanswered reviewer comment are MY move; everything
// else — crickets, re-review, approved-awaiting-merge, queue, auto-merge —
// waits on others. The queue/auto-merge gates are the MAINTAINER's side, so
// they land in waiting_others even when blocked on a human.
function classifyMine(d, me) {
  const reviews = (d.reviews && d.reviews.nodes) || [];
  const comments = (d.comments && d.comments.nodes) || [];
  const lastCommitNode = d.commits && d.commits.nodes && d.commits.nodes[0] && d.commits.nodes[0].commit;
  const lastCommitTs = ts(lastCommitNode && lastCommitNode.committedDate);
  const ci = (lastCommitNode && lastCommitNode.statusCheckRollup && lastCommitNode.statusCheckRollup.state) || "";

  let myLast = lastCommitTs; // pushes are my actions
  let othersLast = 0;
  let changeRequestedAfterMyMove = false;
  let anyReview = false;
  for (const rv of reviews) {
    const who = rv.author && rv.author.login;
    const at = ts(rv.submittedAt);
    if (who === me) {
      myLast = Math.max(myLast, at);
    } else if (!isBot(who)) {
      anyReview = true;
      othersLast = Math.max(othersLast, at);
      if (rv.state === "CHANGES_REQUESTED" && at > myLast) changeRequestedAfterMyMove = true;
    }
    for (const rc of (rv.comments && rv.comments.nodes) || []) {
      const rca = (rc.author && rc.author.login) || "";
      const rcat = ts(rc.createdAt);
      if (!substantial(rc.body)) continue; // reviewer's emoji reply asks nothing of me
      if (rca === me) myLast = Math.max(myLast, rcat);
      else if (!isBot(rca)) othersLast = Math.max(othersLast, rcat);
    }
  }
  for (const c of comments) {
    const who = c.author && c.author.login;
    const at = ts(c.createdAt);
    if (!substantial(c.body)) continue;
    if (who === me) myLast = Math.max(myLast, at);
    else if (!isBot(who)) othersLast = Math.max(othersLast, at);
  }

  if (d.isInMergeQueue) {
    if (ci === "FAILURE" || ci === "ERROR") return { state: "waiting_me", reason: "ci-failing", whenTs: othersLast || lastCommitTs };
    return { state: "waiting_others", reason: "merge-queue", whenTs: lastCommitTs };
  }
  if (d.autoMergeRequest && d.autoMergeRequest.enabledAt) {
    const mss = d.mergeStateStatus;
    if (ci === "FAILURE" || ci === "ERROR" || mss === "BLOCKED" || mss === "BEHIND" || mss === "DIRTY") {
      return { state: "waiting_me", reason: "auto-merge-blocked", whenTs: othersLast || lastCommitTs };
    }
    return { state: "waiting_others", reason: "auto-merge", whenTs: lastCommitTs };
  }
  if (changeRequestedAfterMyMove || d.reviewDecision === "CHANGES_REQUESTED") {
    return { state: "waiting_me", reason: "changes-requested", whenTs: othersLast || lastCommitTs };
  }
  if (ci === "FAILURE" || ci === "ERROR") return { state: "waiting_me", reason: "ci-failing", whenTs: lastCommitTs };
  if (d.mergeable === "CONFLICTING") return { state: "waiting_me", reason: "conflict", whenTs: lastCommitTs };
  if (othersLast > myLast) return { state: "waiting_me", reason: "respond", whenTs: othersLast };
  if (d.reviewDecision === "APPROVED") return { state: "waiting_others", reason: "approved", whenTs: othersLast || lastCommitTs };
  if (!anyReview) return { state: "waiting_others", reason: "awaiting-first-review", whenTs: d.createdAt ? ts(d.createdAt) : lastCommitTs };
  return { state: "waiting_others", reason: "re-review", whenTs: myLast };
}

// Zero-cost per-item responsiveness stats derived from the GraphQL timeline we
// already fetched: when the author last touched this PR/issue and their median
// observed turnaround time (reviewer comment/review → author response/commit).
function authorItemStats(item, kind, nowMs) {
  const author = (item && item.author && item.author.login) || "";
  if (!author || isBot(author)) return null;
  const now = nowMs || Date.now();
  let authorLastTs = ts(item.createdAt);
  const events = [];

  if (kind === "pr") {
    const lastCommitTs = ts(item.commits && item.commits.nodes && item.commits.nodes[0] && item.commits.nodes[0].commit && item.commits.nodes[0].commit.committedDate);
    if (lastCommitTs > 0 && lastCommitTs <= now + 60000) {
      authorLastTs = Math.max(authorLastTs, lastCommitTs);
      events.push({ ts: lastCommitTs, side: "author" });
    }
    for (const rv of (item.reviews && item.reviews.nodes) || []) {
      if (!rv) continue;
      const rvWho = rv.author && rv.author.login;
      const rvAt = ts(rv.submittedAt);
      if (rvAt && rv.state !== "PENDING") {
        if (rvWho === author) {
          authorLastTs = Math.max(authorLastTs, rvAt);
          events.push({ ts: rvAt, side: "author" });
        } else if (!isBot(rvWho) && rv.state !== "APPROVED" && rv.state !== "DISMISSED") {
          events.push({ ts: rvAt, side: "other" });
        }
      }
      for (const rc of (rv.comments && rv.comments.nodes) || []) {
        if (!rc || !substantial(rc.body)) continue;
        const rcWho = rc.author && rc.author.login;
        const rcAt = ts(rc.createdAt);
        if (!rcAt) continue;
        // Pending review comments are invisible to the author until submitted.
        const visibleAt = rvAt && rcWho === rvWho && rcAt < rvAt ? rvAt : rcAt;
        if (rcWho === author) {
          authorLastTs = Math.max(authorLastTs, visibleAt);
          events.push({ ts: visibleAt, side: "author" });
        } else if (!isBot(rcWho)) {
          events.push({ ts: visibleAt, side: "other" });
        }
      }
    }
  }

  for (const c of (item.comments && item.comments.nodes) || []) {
    if (!c || !substantial(c.body)) continue;
    const cWho = c.author && c.author.login;
    const cAt = ts(c.createdAt);
    if (!cAt) continue;
    if (cWho === author) {
      authorLastTs = Math.max(authorLastTs, cAt);
      events.push({ ts: cAt, side: "author" });
    } else if (!isBot(cWho)) {
      events.push({ ts: cAt, side: "other" });
    }
  }

  events.sort((a, b) => a.ts - b.ts);
  let pendingSince = 0;
  const deltas = [];
  for (const e of events) {
    if (e.side === "other") {
      if (!pendingSince) pendingSince = e.ts;
    } else if (e.side === "author" && pendingSince && e.ts > pendingSince) {
      deltas.push(e.ts - pendingSince);
      pendingSince = 0;
    }
  }
  let replyMs = null;
  if (deltas.length) {
    deltas.sort((a, b) => a - b);
    const mid = Math.floor(deltas.length / 2);
    replyMs = deltas.length % 2 ? deltas[mid] : Math.round((deltas[mid - 1] + deltas[mid]) / 2);
  }
  return { authorLastTs, replyMs, replyRounds: deltas.length };
}

function buildAuthorActivity(profile, itemStats, nowMs) {
  if (!profile) return null;
  const now = nowMs || Date.now();
  const daysSinceActive = daysSinceDate(profile.lastActiveDate, now);
  const itemLastTs = (itemStats && itemStats.authorLastTs) || 0;
  const itemAgeHours = itemLastTs > 0 ? Math.max(0, (now - itemLastTs) / 3600000) : null;
  const itemAgeDays = itemAgeHours != null ? Math.floor(itemAgeHours / 24) : null;
  const effectiveDays = daysSinceActive != null && itemAgeDays != null
    ? Math.min(daysSinceActive, itemAgeDays)
    : (daysSinceActive != null ? daysSinceActive : itemAgeDays);
  const st = profile.status && (!profile.status.expiresAt || !ts(profile.status.expiresAt) || ts(profile.status.expiresAt) > now)
    ? profile.status : null;

  const fastRecent = effectiveDays != null && (
    (effectiveDays <= 2 && (
      profile.activeDays14 >= 6 ||
      profile.activeDays7 >= 3 ||
      (itemAgeHours != null && itemAgeHours <= 24) ||
      (itemStats && itemStats.replyMs != null && itemStats.replyMs <= 24 * 3600 * 1000)
    )) ||
    // Regular weekday developer checked on Monday morning (Fri → Mon = 3d).
    (effectiveDays <= 3 && profile.activeDays14 >= 8)
  );

  let tier = "slow";
  if (st && st.busy) tier = "busy";
  else if (fastRecent) tier = "fast";
  else if (
    (effectiveDays != null && effectiveDays <= 10) ||
    (effectiveDays != null && effectiveDays <= 14 && profile.activeDays30 >= 4)
  ) tier = "moderate";

  return {
    tier,
    lastActiveDate: profile.lastActiveDate || "",
    daysSinceActive,
    activeDays7: profile.activeDays7,
    activeDays14: profile.activeDays14,
    activeDays30: profile.activeDays30,
    total30: profile.total30,
    hasPrivate: !!profile.hasPrivate,
    status: st ? { busy: !!st.busy, message: st.message || "", emoji: st.emoji || "", expiresAt: st.expiresAt || "" } : null,
    replyMs: itemStats && itemStats.replyMs != null ? itemStats.replyMs : null,
    replyRounds: itemStats ? itemStats.replyRounds : 0,
    itemLastTs,
  };
}

// When I last acted on this PR (review, thread reply, or comment); 0 if never.
function myLastActionTs(d, me) {
  let myLast = 0;
  const note = (who, at) => { if (who === me && at) myLast = Math.max(myLast, at); };
  for (const rv of (d.reviews && d.reviews.nodes) || []) {
    if (!rv) continue;
    note(rv.author && rv.author.login, ts(rv.submittedAt));
    for (const rc of (rv.comments && rv.comments.nodes) || []) if (rc) note(rc.author && rc.author.login, ts(rc.createdAt));
  }
  for (const cm of (d.comments && d.comments.nodes) || []) if (cm) note(cm.author && cm.author.login, ts(cm.createdAt));
  return myLast;
}

// True when a maintainer other than me (and not the author) reviewed or
// commented after my last action — the PR is in someone else's hands too.
function othersEngagedSince(d, me) {
  const author = (d.author && d.author.login) || "";
  let myLast = 0;
  const others = [];
  const note = (who, at) => {
    if (!at) return;
    if (who === me) myLast = Math.max(myLast, at);
    else if (who && who !== author && !isBot(who)) others.push(at);
  };
  for (const rv of (d.reviews && d.reviews.nodes) || []) {
    if (!rv) continue;
    note(rv.author && rv.author.login, ts(rv.submittedAt));
    for (const rc of (rv.comments && rv.comments.nodes) || []) if (rc) note(rc.author && rc.author.login, ts(rc.createdAt));
  }
  for (const cm of (d.comments && d.comments.nodes) || []) if (cm) note(cm.author && cm.author.login, ts(cm.createdAt));
  return others.some((at) => at > myLast);
}

function card(pr, verdict, extra) {
  // CI rollup rides the last-commit lookup (single field, same batched query);
  // search-API cards (inbox/merged) simply carry no ci.
  const lastCommit = pr.commits && pr.commits.nodes && pr.commits.nodes[0] && pr.commits.nodes[0].commit;
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: (pr.author && pr.author.login) || "",
    isDraft: !!pr.isDraft,
    state: verdict && verdict.state ? verdict.state : verdict,
    reason: verdict && verdict.reason ? verdict.reason : "",
    when: extra && extra.when ? extra.when : "",
    whenTs: extra && extra.whenTs ? extra.whenTs : 0,
    mergeable: pr.mergeable,
    ci: (lastCommit && lastCommit.statusCheckRollup && lastCommit.statusCheckRollup.state) || "",
    // PR size stats (GraphQL cards only; search-API cards leave them null)
    files: typeof pr.changedFiles === "number" ? pr.changedFiles : null,
    additions: typeof pr.additions === "number" ? pr.additions : null,
    deletions: typeof pr.deletions === "number" ? pr.deletions : null,
    // Set when GitHub could not serialize one review node but the rest of the
    // PR arrived: the card is real, the review timeline is slightly incomplete.
    partial: !!pr.partialReviews,
  };
}

// ---------------------------------------------------------------- host: aggregation + cache

const cache = new Map(); // key -> {at, refreshing, promise, stale} (rollingRefresh)
const TTL_MS = 60000;
// Idle floor between COMPLETED cycles: the widget polls ~every minute (cheap
// cache reads), and a plain 60s TTL would start cycles back-to-back, pinning
// the search lane at its 15/min ceiling around the clock. A 3-minute floor
// keeps sustained traffic near ~13/min while data is never more than a
// couple of minutes behind.
const CYCLE_FLOOR_MS = 180000;

// ---------------------------------------------------------------- host: inbox relevance (model re-rank)
// Optional second layer over the deterministic baseline (lib/relevance.js).
// The LLM service is read WITHOUT an inject requirement so a profile without
// it keeps the board running on the baseline alone. One call per (repo,
// inbox-set): the content hash means an unchanged Inbox never re-bills, and
// the cycle never waits — the snapshot ships with baseline scores and the
// model's ranking is folded into the cached snapshot when it lands.
let hostCtx = null;
const rerankCache = new Map(); // cacheKey -> { hash, at, ranking, model }
const rerankInFlight = new Set(); // cacheKey

// "provider/model" (or "provider:model") wins; "off" disables; otherwise the
// account's default chat model, else the first routable model.
async function resolveLlmRoute(llm, wanted) {
  const w = String(wanted || "").trim();
  if (/^off$/i.test(w)) return null;
  const m = /^([A-Za-z0-9._-]+)\/(.+)$/.exec(w) || /^([A-Za-z0-9._-]+):(.+)$/.exec(w);
  if (w && !m) return null;
  if (m) return { provider: m[1], model: m[2].trim() };
  try {
    const mc = hostCtx && hostCtx.get && hostCtx.get("modelController");
    if (mc && typeof mc.catalog === "function") {
      const c = await mc.catalog();
      if (c && c.default && c.default.provider && c.default.model) return { provider: c.default.provider, model: c.default.model };
    }
  } catch (e) { /* fall through */ }
  try {
    const ps = llm.listProviders();
    const p = Array.isArray(ps) && ps.length ? ps[0].id : "";
    if (p) {
      const ms = await llm.listModels(p);
      if (Array.isArray(ms) && ms.length && ms[0].id) return { provider: p, model: ms[0].id };
    }
  } catch (e) { /* fall through */ }
  return null;
}

function msgId() {
  const c = globalThis.crypto;
  return c && c.randomUUID ? c.randomUUID() : "pb-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

// One direct ctx.llm.stream() call (single attempt by contract); returns the
// assembled text or throws.
async function llmText(llm, route, system, user, signal) {
  const messages = [{ id: msgId(), role: "user", content: [{ type: "text", text: user }], source: { kind: "dsh-pr-board-relevance" } }];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), RERANK_TIMEOUT_MS);
  if (timer.unref) timer.unref();
  signal && signal.addEventListener("abort", () => ac.abort(), { once: true });
  try {
    let text = "";
    const stream = await llm.stream({ provider: route.provider, model: route.model, messages, system, temperature: 0, maxTokens: RERANK_MAX_TOKENS, purpose: "pr-board-relevance", signal: ac.signal });
    for await (const chunk of stream) {
      if (!chunk) continue;
      if (chunk.type === "text-delta" && typeof chunk.text === "string") text += chunk.text;
      else if (chunk.type === "finish" && chunk.reason && (chunk.reason.kind === "error" || chunk.reason.kind === "aborted")) {
        throw new Error("llm " + chunk.reason.kind + ": " + ((chunk.reason.failure && chunk.reason.failure.message) || ""));
      }
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function runRerank(llm, route, history, inbox, interests, me) {
  const prompt = buildRerankPrompt(history, inbox, interests, me);
  const text = await llmText(llm, route, prompt.system, prompt.user);
  return parseLlmRanking(text, inbox);
}

// A failed call is remembered against the same content hash so a quota
// outage (RATE_LIMIT / QUOTA) is not retried every cycle; after this long
// the unchanged Inbox gets one fresh attempt.
const RERANK_RETRY_MS = 30 * 60 * 1000;

function rerankErrorText(e) {
  const code = e && e.code ? String(e.code) + ": " : "";
  return (code + String((e && e.message) || e || "error")).replace(/\s+/g, " ").slice(0, 160);
}

// Attach the best available ranking to the inbox cards of a fresh cycle and
// record the outcome on the snapshot (`out.relevance`): state "off" = no
// model route or disabled, "pending" = call in flight, "ok" = model ranking
// applied, "error" = model unavailable and cards keep the heuristic. A
// cached model ranking is reused while the content hash is unchanged;
// otherwise the baseline is applied now and the model's answer folded in
// later — the cycle never waits for it.
function scheduleRerank(cacheKey, me, history, inbox, cfg, out) {
  baselineRelevance(inbox, history, me, Date.now());
  const setStatus = (s) => { if (out) out.relevance = s; return s; };
  const llm = hostCtx && hostCtx.get && hostCtx.get("llm");
  if (!llm || !inbox.length || !history.length) return setStatus({ state: "off" });
  const wanted = cfg && cfg.relevanceModel;
  if (/^off$/i.test(String(wanted || "").trim())) return setStatus({ state: "off" });
  const interests = (cfg && cfg.relevanceInterests) || "";
  const cached = rerankCache.get(cacheKey);
  setStatus({ state: "pending" });
  (async () => {
    const route = await resolveLlmRoute(llm, wanted);
    if (!route) return setStatus({ state: "off", error: "no model route available" });
    const hash = rerankHash(history, inbox, interests, route);
    if (cached && cached.hash === hash && Date.now() - cached.at < RERANK_TTL_MS) {
      if (cached.ranking) {
        mergeRerank(inbox, cached.ranking, route.model);
        return setStatus({ state: "ok", model: route.model });
      }
      if (Date.now() - cached.at < RERANK_RETRY_MS) return setStatus({ state: "error", error: cached.error, model: route.model });
      rerankCache.delete(cacheKey); // cooldown over: one fresh attempt below
    } else if (cached && !cached.ranking && cached.hash !== hash) {
      rerankCache.delete(cacheKey); // content changed: the old failure says nothing
    }
    if (rerankInFlight.has(cacheKey)) return;
    rerankInFlight.add(cacheKey);
    try {
      const ranking = await runRerank(llm, route, history, inbox, interests, me);
      if (!ranking) {
        const error = "model returned no usable ranking";
        rerankCache.set(cacheKey, { hash, at: Date.now(), ranking: null, error });
        return setStatus({ state: "error", error, model: route.model });
      }
      rerankCache.set(cacheKey, { hash, at: Date.now(), ranking, model: route.model });
      // The cards are the live objects inside the cached snapshot, so this
      // mutation is what the next poll serves — no second collect needed.
      mergeRerank(inbox, ranking, route.model);
      saveSnapshot();
      setStatus({ state: "ok", model: route.model });
    } catch (e) {
      // Silent degradation: the board keeps the heuristic; remember the
      // failure against this hash so an outage is not re-hit every cycle.
      const error = rerankErrorText(e);
      rerankCache.set(cacheKey, { hash, at: Date.now(), ranking: null, error });
      setStatus({ state: "error", error, model: route.model });
    } finally {
      rerankInFlight.delete(cacheKey);
    }
  })();
}

async function collect(repo, me, days, relevanceCfg) {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error("repo must be owner/name");
  const cfg = relevanceCfg || await readHostCfg().catch(() => null);

  const open = ["--state", "open"];

  // Inactivity filter: anything whose updatedAt (any touch — comments, pushes,
  // label changes) is older than N days drops out of every column. days<=0
  // disables it. Applied host-side so the counts the sidebar shows agree with
  // the board, and the threshold rides the cache key.
  const daysN = Number(days);
  const cutoff = Number.isFinite(daysN) && daysN > 0 ? Date.now() - daysN * 86400 * 1000 : 0;
  const active = (iso) => !cutoff || ts(iso) >= cutoff;

  // Four pools: review-requested / reviewed-by / commented (open) / recent involvement (incl. merged)
  // Issue pools degrade to empty on failure — issue data must never sink the
  // PR board (the sidebar's "error" chip should only mean the PR pipeline died).
  const iss = (p) => p.then((v) => v, () => []);
  const [requested, reviewed, commented, recent, newest, issAssigned, issMentioned, issCommented, issRecent, issNewest] = await Promise.all([
    ghSearch(repo, [`review-requested:${me}`], [...open, "--limit", "50"]),
    ghSearch(repo, [`reviewed-by:${me}`], [...open, "--limit", "50"]),
    ghSearch(repo, [`commenter:${me}`], [...open, "--limit", "50"]),
    ghSearch(repo, [`reviewed-by:${me}`], ["--sort", "updated", "--limit", "30"]),
    ghSearch(repo, [], [...open, "--sort", "created", "--limit", String(INBOX_POOL)]),
    iss(ghSearchIssues(repo, [`assignee:${me}`], [...open, "--limit", "50"])),
    iss(ghSearchIssues(repo, [`mentions:${me}`], [...open, "--limit", "50"])),
    iss(ghSearchIssues(repo, [`commenter:${me}`], [...open, "--limit", "50"])),
    iss(ghSearchIssues(repo, [`involves:${me}`], ["--sort", "updated", "--limit", "30"])),
    // Issue Inbox candidate pool: the newest open issues fetched for triage,
    // from which the client-side author/keyword filters narrow. The same
    // 100-item single request the PR Inbox pool costs — no GraphQL details.
    iss(ghSearchIssues(repo, [], [...open, "--sort", "created", "--limit", String(INBOX_POOL)])),
  ]);

  const requestedSet = new Set(requested.map((p) => p.number));
  const involvedMap = new Map();
  for (const p of [...requested, ...reviewed, ...commented]) involvedMap.set(p.number, p);
  // My review history (open + recently merged) feeds Inbox relevance: the
  // same pools already fetched, nothing extra.
  const historyMap = new Map();
  for (const p of [...reviewed, ...commented, ...recent]) {
    if (p.author && p.author.login !== me) historyMap.set(p.number, p);
  }
  const history = [...historyMap.values()];

  // merged: recently merged PRs I reviewed
  const merged = recent
    .filter((p) => p.state === "merged" && active(p.closedAt))
    .sort((a, b) => ts(b.closedAt) - ts(a.closedAt))
    .slice(0, 8)
    .map((p) => card(p, { state: "merged", reason: "" }, { when: p.closedAt, whenTs: ts(p.closedAt) }));

  // Involved open PRs: fetch decision details via GraphQL
  const numbers = [...involvedMap.values()].filter((p) => active(p.updatedAt)).map((p) => p.number);
  const details = numbers.length ? await ghDetails(owner, name, numbers) : [];
  const detailMap = new Map(details.map((d) => [d.number, d]));

  const cols = { waiting_me: [], waiting_author: [], ready_merge: [], inbox: [] };
  const prStatsByNum = new Map();
  for (const num of numbers) {
    const d = detailMap.get(num);
    if (!d || d.state !== "OPEN") continue;
    if (!active(d.updatedAt)) continue; // dormant beyond the inactivity window
    const verdict = classify(d, me, requestedSet);
    if (typeof verdict === "string") continue; // mine / other: not shown
    let when = "", whenTs = 0;
    if (verdict.state === "waiting_me") {
      const lastCommit = d.commits && d.commits.nodes[0] && d.commits.nodes[0].commit;
      whenTs = Math.max(ts(d.updatedAt), ts(lastCommit && lastCommit.committedDate));
    } else if (verdict.state === "ready_merge" || verdict.state === "waiting_author") {
      whenTs = ts(d.updatedAt);
    }
    if (whenTs) when = new Date(whenTs).toISOString();
    prStatsByNum.set(d.number, authorItemStats(d, "pr"));
    const c = card(d, verdict, { when, whenTs });
    // "Which waiting PR first" (lib/priority.js): the author's last action is
    // exactly `whenTs` for this state, so the score rides the same fields.
    if (verdict.state === "waiting_me") {
      const total = typeof c.additions === "number" && typeof c.deletions === "number" ? c.additions + c.deletions : null;
      const myLast = myLastActionTs(d, me);
      // What it takes to clear the item: the lines pushed since my last
      // review when I have one, otherwise the whole PR.
      const linesToRead = myLast > 0 ? linesSince(d.commitSizes, myLast) : total;
      c.priority = priorityScore({
        reason: verdict.reason, lastActionTs: whenTs, nowMs: Date.now(),
        lines: total, linesToRead,
        othersEngaged: othersEngagedSince(d, me), ci: c.ci, mergeable: d.mergeable, isDraft: d.isDraft,
      });
    }
    cols[verdict.state].push(c);
  }

  // inbox: newest open PRs I'm not involved in, up to INBOX_POOL deep (the
  // client filters narrow this pool by draft/author/keyword). Filtered on
  // updatedAt, not createdAt — a 40-day-old PR the author still pushes to is
  // active.
  for (const p of newest) {
    if (involvedMap.has(p.number) || (p.author && p.author.login) === me) continue;
    if (!active(p.updatedAt)) continue;
    cols.inbox.push(card(p, { state: "inbox", reason: "" }, { when: p.createdAt, whenTs: ts(p.createdAt) }));
  }

  cols.waiting_me.sort((a, b) => b.whenTs - a.whenTs);
  cols.waiting_author.sort((a, b) => b.whenTs - a.whenTs);
  cols.ready_merge.sort((a, b) => b.whenTs - a.whenTs);
  cols.inbox.sort((a, b) => b.whenTs - a.whenTs);
  const relevanceKey = repo + "#" + me;

  // ---------------- issues: support-queue view ----------------
  const assignedSet = new Set(issAssigned.map((i) => i.number));
  const mentionedSet = new Set(issMentioned.map((i) => i.number));
  const issueMap = new Map();
  for (const i of [...issAssigned, ...issMentioned, ...issCommented]) issueMap.set(i.number, i);

  const issueCols = { waiting_me: [], waiting_reporter: [], inbox: [], closed_recent: [] };
  const issueStatsByNum = new Map();
  const issueNumbers = [...issueMap.values()].filter((p) => active(p.updatedAt)).map((p) => p.number);
  const issueDetails = issueNumbers.length ? await ghIssueDetails(owner, name, issueNumbers) : [];
  const issueDetailMap = new Map(issueDetails.map((d) => [d.number, d]));
  for (const num of issueNumbers) {
    const d = issueDetailMap.get(num);
    if (!d || d.state !== "OPEN") continue;
    if (!active(d.updatedAt)) continue;
    const verdict = classifyIssue(d, me, assignedSet, mentionedSet);
    if (typeof verdict === "string") continue;
    const when = verdict.whenTs ? new Date(verdict.whenTs).toISOString() : "";
    issueStatsByNum.set(d.number, authorItemStats(d, "issue"));
    issueCols[verdict.state].push(card(d, { state: verdict.state, reason: verdict.reason }, { when, whenTs: verdict.whenTs || 0 }));
  }
  // Issue inbox: newest open issues I haven't been assigned, mentioned on, or
  // commented on — and didn't author. Search-API cards only (no detail calls),
  // so the pool costs one paced search; the client filters narrow it by author
  // and keyword exactly like the PR Inbox. Filtered on updatedAt, not
  // createdAt: an old issue the reporter is still discussing stays triageable.
  for (const i of issNewest) {
    if (issueMap.has(i.number) || (i.author && i.author.login) === me) continue;
    if (!active(i.updatedAt)) continue;
    issueCols.inbox.push(card(i, { state: "inbox", reason: "" }, { when: i.createdAt, whenTs: ts(i.createdAt) }));
  }
  // recently closed issues I was involved in (regression watch), newest first
  const CLOSED_WINDOW_MS = 14 * 86400 * 1000;
  const closedRecent = issRecent
    .filter((i) => i.state === "CLOSED" && Date.now() - ts(i.closedAt) < CLOSED_WINDOW_MS && active(i.closedAt))
    .sort((a, b) => ts(b.closedAt) - ts(a.closedAt))
    .slice(0, 8)
    .map((i) => card(i, { state: "closed_recent", reason: "" }, { when: i.closedAt, whenTs: ts(i.closedAt) }));
  issueCols.closed_recent = closedRecent;

  issueCols.waiting_me.sort((a, b) => b.whenTs - a.whenTs);
  issueCols.waiting_reporter.sort((a, b) => b.whenTs - a.whenTs);
  issueCols.inbox.sort((a, b) => b.whenTs - a.whenTs);

  // Enrich involved PR/issue cards only (never Inbox, Merged, or Recently closed)
  // with deduplicated, cached GitHub author activity + per-item reply speed.
  const involvedPrCards = [...cols.waiting_me, ...cols.waiting_author, ...cols.ready_merge];
  const involvedIssueCards = [...issueCols.waiting_me, ...issueCols.waiting_reporter];
  const authorLogins = [];
  for (const c of [...involvedPrCards, ...involvedIssueCards]) {
    if (c.author && c.author !== me && !isBot(c.author)) authorLogins.push(c.author);
  }
  if (authorLogins.length) {
    const activityMap = await ghAuthorActivities(authorLogins);
    const enrichedNow = Date.now();
    for (const c of involvedPrCards) {
      if (!c.author || c.author === me || isBot(c.author)) continue;
      const act = buildAuthorActivity(activityMap.get(c.author.toLowerCase()) || null, prStatsByNum.get(c.number) || null, enrichedNow);
      if (act) c.authorActivity = act;
    }
    for (const c of involvedIssueCards) {
      if (!c.author || c.author === me || isBot(c.author)) continue;
      const act = buildAuthorActivity(activityMap.get(c.author.toLowerCase()) || null, issueStatsByNum.get(c.number) || null, enrichedNow);
      if (act) c.authorActivity = act;
    }
  }

  const out = {
    ok: true,
    repo,
    user: me,
    generatedAt: new Date().toISOString(),
    counts: {
      waiting_me: cols.waiting_me.length,
      waiting_author: cols.waiting_author.length,
      ready_merge: cols.ready_merge.length,
      merged: merged.length,
      inbox: cols.inbox.length,
    },
    columns: { ...cols, merged },
    issueCounts: {
      waiting_me: issueCols.waiting_me.length,
      waiting_reporter: issueCols.waiting_reporter.length,
      inbox: issueCols.inbox.length,
      closed_recent: issueCols.closed_recent.length,
    },
    issueColumns: issueCols,
    warning: detailWarning(details, issueDetails),
    incomplete: { pr: details.failedNumbers || [], issue: issueDetails.failedNumbers || [] },
  };
  scheduleRerank(relevanceKey, me, history, cols.inbox, cfg, out);
  return out;
}

// Rolling refresh: a paced cycle for several repos takes minutes — far longer
// than the 60s TTL — so a naive TTL refresh would enqueue a second full cycle
// while the first is still draining. The `refreshing` flag makes every request
// that arrives mid-cycle serve the last COMPLETED snapshot (tagged
// refreshing:true) and leave the running cycle alone: its pending searches
// keep draining through the paced lane, and the next cycle starts only after
// this one finishes (rolling continuation, never a restart from scratch).
// Cold starts have no stale snapshot; instead of blocking the response for
// the minutes a full paced cycle takes, they answer within a short grace and
// report a retryable loading marker — the cycle keeps draining host-side and
// the client's fast follow-up polls stream each repo in as it completes.
const FIRST_LOAD_WAIT_MS = 20000;
const LOADING_MSG =
  "first snapshot still loading (paced searches) — it keeps draining in the background and appears as soon as it completes";

// ---------------------------------------------------------------- disk snapshot
// The rolling cache is process memory, so a `dsh web` restart used to wipe
// every repo back to a cold start even though a complete snapshot existed
// minutes earlier. Persist each COMPLETED cycle (value + timestamp) to
// ~/.dsh/pr-board.snapshot.json, debounced, and pre-load it at boot: after a
// restart the board serves the snapshot instantly and rolls a fresh cycle in
// the background, exactly like any other stale-serve path.
const SNAP_FILE = join(homedir(), ".dsh", "pr-board.snapshot.json");
const SNAP_DEBOUNCE_MS = 5000;
let snapTimer = null;

function loadSnapshot() {
  readFile(SNAP_FILE, "utf8")
    .then((raw) => {
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object" || !Array.isArray(data.entries)) return;
      // Same freshness rule as saveSnapshot: older than a day is too stale to
      // serve — a paced rebuild is more honest than week-old data.
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const e of data.entries) {
        if (!e || typeof e.key !== "string" || typeof e.at !== "number" || e.at < cutoff || !e.v || typeof e.v !== "object") continue;
        if (cache.has(e.key)) continue; // live state always wins
        e.v.refreshing = false;
        cache.set(e.key, { at: e.at, refreshing: false, promise: Promise.resolve(e.v), stale: null });
      }
    })
    .catch(() => {}); // no snapshot yet (first ever boot) or corrupt — cold start as before
}

function saveSnapshot() {
  if (snapTimer) return;
  snapTimer = setTimeout(() => {
    snapTimer = null;
    const entries = [];
    for (const [key, entry] of cache) {
      if (entry.refreshing || !entry.promise) continue;
      entry.promise.then((v) => {
        if (v && v.ok) entries.push({ key, at: entry.at, v });
      }, () => {});
    }
    // entry.promise resolution is synchronous-safe here (completed entries
    // hold settled promises), so the microtask below runs after all .thens.
    Promise.resolve().then(() => {
      // Only keep recent snapshots: ones older than a day are stale enough
      // that a cold-paced rebuild is more honest than serving week-old data.
      const cutoff = Date.now() - 24 * 3600 * 1000;
      writeFile(SNAP_FILE, JSON.stringify({ savedAt: Date.now(), entries: entries.filter((e) => e.at >= cutoff) }) + "\n", "utf8").catch(() => {});
    });
  }, SNAP_DEBOUNCE_MS);
  if (snapTimer.unref) snapTimer.unref();
}

loadSnapshot();

function loadingPayload(key) {
  const p = progressReg.get(key) || { done: 0, total: 0 };
  return { ok: false, loading: true, refreshing: true, progress: { done: p.done, total: p.total }, error: LOADING_MSG };
}

function retainIncompleteCards(next, previous) {
  for (const [kind, columnsKey, countsKey, keys] of [
    ["pr", "columns", "counts", ["waiting_me", "waiting_author", "ready_merge"]],
    ["issue", "issueColumns", "issueCounts", ["waiting_me", "waiting_reporter"]],
  ]) {
    const missing = new Set(next.incomplete[kind] || []);
    if (!missing.size) continue;
    const oldCols = previous[columnsKey] || {};
    const newCols = next[columnsKey];
    for (const key of keys) {
      const seen = new Set(newCols[key].map((c) => c.number));
      for (const c of oldCols[key] || []) if (missing.has(c.number) && !seen.has(c.number)) {
        newCols[key].push({ ...c, stale: true }); seen.add(c.number);
      }
      newCols[key].sort((a, b) => b.whenTs - a.whenTs);
      next[countsKey][key] = newCols[key].length;
    }
  }
}

function rollingRefresh(cache, key, minAge, collect) {
  const hit = cache.get(key);
  if (hit) {
    if (hit.refreshing) {
      if (hit.stale) return hit.stale.then((o) => ((o.refreshing = true), (o.progress = null), o)); // mid-cycle: last good data, tagged
      return Promise.resolve(loadingPayload(key));
    }
    if (Date.now() - hit.at < minAge) return hit.promise;
  }
  const entry = { at: hit ? hit.at : Date.now(), refreshing: true, promise: null, stale: (hit && hit.promise) || null };
  progressReg.set(key, { done: 0, total: 0 });
  progressKey = key;
  const started = collect(); // enqueues this cycle's searches synchronously
  progressKey = null;
  entry.promise = started
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }))
    .then(async (v) => {
      // A broken detail node must not freeze Inbox. Retain known classifications
      // only for failed PR/issue numbers; healthy cards and Inbox remain fresh.
      if (v.ok && v.incomplete && entry.stale) {
        const previous = await entry.stale;
        if (previous.ok) retainIncompleteCards(v, previous);
      }
      entry.at = Date.now(); entry.refreshing = false; entry.stale = null;
      v.refreshing = false; v.progress = null; progressReg.delete(key); saveSnapshot(); return v;
    });
  cache.set(key, entry);
  if (entry.stale) return entry.stale.then((o) => ((o.refreshing = true), (o.progress = null), o));
  return Promise.race([
    entry.promise,
    sleep(FIRST_LOAD_WAIT_MS).then(() => loadingPayload(key)),
  ]);
}

async function boardData(repo, me, fresh, days) {
  const key = repo + "#" + me + "#" + (days || 0);
  // fresh=1 (the Refresh button) re-kicks a FINISHED cycle sooner — the 8s
  // floor still guards against click-spam — but never duplicates one that is
  // mid-flight.
  const minAge = fresh ? 8000 : Math.max(TTL_MS, CYCLE_FLOOR_MS);
  return rollingRefresh(cache, key, minAge, () => collect(repo, me, days));
}

async function boardDataMulti(repos, me, fresh, days) {
  // One collect() per repo, each cached independently; a repo that fails
  // degrades to its own error entry instead of sinking the whole response.
  // The "mine" view (PRs I authored in the watched repos) rides along, cached apart.
  const [out, mine] = await Promise.all([
    Promise.all(
      repos.map(async (repo) => {
        try {
          const d = await boardData(repo, me, fresh, days);
          if (!d.ok) return { repo, ok: false, error: d.error, loading: !!d.loading, refreshing: !!d.refreshing, progress: d.progress || null };
          return { repo, ok: true, refreshing: !!d.refreshing, generatedAt: d.generatedAt, warning: d.warning || "", counts: d.counts, columns: d.columns, issueCounts: d.issueCounts, issueColumns: d.issueColumns, relevance: d.relevance || null };
        } catch (e) {
          return { repo, ok: false, error: String((e && e.message) || e) };
        }
      })
    ),
    boardDataMine(me, fresh, days, repos),
  ]);
  // Aggregate "an update is in flight" so the client can fast-poll and stream
  // repos in as each paced cycle completes instead of waiting for the whole
  // round to finish.
  const updating = out.some((r) => r.refreshing) || !!(mine && mine.refreshing);
  return { ok: true, user: me, generatedAt: new Date().toISOString(), updating, repos: out, mine };
}

// "owner/name" out of a PR url — the global author search spans repos, so the
// board's repo identity comes from each result itself.
function repoFromUrl(url) {
  const m = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\//.exec(url || "");
  return m ? m[1] + "/" + m[2] : "";
}

async function collectMine(me, days, repos) {
  const open = ["--state", "open"];
  const [mineOpen, mineRecent] = await Promise.all([
    ghSearchAllPrs([`author:${me}`], [...open, "--limit", "50"]),
    ghSearchAllPrs([`author:${me}`], ["--sort", "updated", "--limit", "30"]),
  ]);

  const daysN = Number(days);
  const cutoff = Number.isFinite(daysN) && daysN > 0 ? Date.now() - daysN * 86400 * 1000 : 0;
  const active = (iso) => !cutoff || ts(iso) >= cutoff;

  // The author search is repo-less by necessity (no gh search qualifier lists
  // N repos), so scope it back to the watch list here: a PR in a repo the
  // board does not track has no row to be counted against, which is what made
  // the widget's own numbers and the rail badge disagree. Undefined/empty
  // means "no watch list configured" and keeps every repo.
  // GitHub echoes the canonical casing (deepspeedai/DeepSpeed) while the
  // config may hold any (deepspeedai/deepspeed), so match case-insensitively.
  const watched = Array.isArray(repos) && repos.length
    ? new Set(repos.map((r) => String(r).toLowerCase()))
    : null;
  const inScope = (repo) => !watched || watched.has(repo.toLowerCase());

  // Group open PRs by repo for the batched per-repo detail fetches.
  const byRepo = new Map();
  for (const p of mineOpen) {
    const repo = repoFromUrl(p.url);
    if (!repo || !inScope(repo) || !active(p.updatedAt)) continue;
    if (!byRepo.has(repo)) byRepo.set(repo, []);
    byRepo.get(repo).push(p.number);
  }
  const mineWarnings = [];
  const detailLists = await Promise.all(
    [...byRepo.entries()].map(async ([repo, numbers]) => {
      const [owner, name] = repo.split("/");
      try {
        const details = await ghAliasedDetails(owner, name, numbers, "pullRequest", DETAIL_FIELDS);
        if (details.warnings.length) mineWarnings.push(repo + ": " + detailWarning(details));
        return details.map((d) => ({ ...d, repo }));
      } catch (e) {
        mineWarnings.push(repo + ": " + String(e.message || e));
        return []; // one repo's details failing must not sink the whole view
      }
    })
  );

  const cols = { waiting_me: [], waiting_others: [] };
  for (const d of detailLists.flat()) {
    if (d.state !== "OPEN" || !active(d.updatedAt)) continue;
    const verdict = classifyMine(d, me);
    const when = verdict.whenTs ? new Date(verdict.whenTs).toISOString() : "";
    const c = card(d, { state: verdict.state, reason: verdict.reason }, { when, whenTs: verdict.whenTs || 0 });
    c.repo = d.repo;
    cols[verdict.state].push(c);
  }
  const CLOSED_WINDOW_MS = 14 * 86400 * 1000;
  const merged = mineRecent
    .filter((p) => p.state === "merged" && Date.now() - ts(p.closedAt) < CLOSED_WINDOW_MS && active(p.closedAt) && inScope(repoFromUrl(p.url)))
    .sort((a, b) => ts(b.closedAt) - ts(a.closedAt))
    .slice(0, 8)
    .map((p) => {
      const c = card(p, { state: "merged", reason: "" }, { when: p.closedAt, whenTs: ts(p.closedAt) });
      c.repo = repoFromUrl(p.url);
      return c;
    });

  cols.waiting_me.sort((a, b) => b.whenTs - a.whenTs);
  cols.waiting_others.sort((a, b) => b.whenTs - a.whenTs);
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    warning: mineWarnings.join("; ").slice(0, 600),
    counts: { waiting_me: cols.waiting_me.length, waiting_others: cols.waiting_others.length, merged: merged.length },
    columns: { ...cols, merged },
  };
}

async function boardDataMine(me, fresh, days, repos) {
  // The watch list scopes the result, so it belongs in the cache key: editing
  // the repo list must not serve a view built for the previous scope.
  const scope = Array.isArray(repos) && repos.length
    ? repos.map((r) => String(r).toLowerCase()).sort().join(",")
    : "*";
  const key = "mine#" + me + "#" + (days || 0) + "#" + scope;
  const minAge = fresh ? 8000 : Math.max(TTL_MS, CYCLE_FLOOR_MS);
  return rollingRefresh(cache, key, minAge, () => collectMine(me, days, repos));
}

// Resolved-username cache: with a blank configured username every /data call
// used to hit `gh api user` — one REST call per refresh per browser for a fact
// that changes ~never. 10-minute TTL.
const userCache = new Map();
const USER_TTL_MS = 10 * 60 * 1000;

async function resolveUser(user) {
  if (user) return user;
  const hit = userCache.get("me");
  if (hit && Date.now() - hit.at < USER_TTL_MS) return hit.login;
  const r = await gh(["api", "user", "-q", ".login"]);
  if (!r.ok) throw new Error("gh api user failed: " + ghError(r));
  const login = r.stdout.trim();
  userCache.set("me", { at: Date.now(), login });
  return login;
}

// ---------------------------------------------------------------- host: routes

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------- host: shared config
// Survives plugin reinstalls (lives in ~/.dsh, not the managed package dir)
// and is shared by every browser/device hitting this web UI. Only the fields
// that make sense account-wide sync; per-device preferences (poll interval)
// stay in each browser's localStorage.

const HOST_CFG_FILE = join(homedir(), ".dsh", "pr-board.config.json");

function sanitizeCfg(c) {
  if (!c || typeof c !== "object") return null;
  const repos = Array.isArray(c.repos)
    ? c.repos.filter((r) => typeof r === "string" && /^[^/\s]+\/[^/\s]+$/.test(r)).slice(0, 50)
    : [];
  const user = typeof c.user === "string" ? c.user.slice(0, 80) : "";
  const autoprompt = c.autoprompt !== false;
  const days = Number(c.inactiveDays);
  const inactiveDays = Number.isFinite(days) ? Math.min(365, Math.max(0, Math.round(days))) : 30;
  // Inbox relevance ranking: optional "provider/model" route for the re-rank
  // call ("" = account default, "off" = baseline only) and the free-text
  // topics the user cares about, fed to the model as explicit interest.
  const relevanceModel = typeof c.relevanceModel === "string" ? c.relevanceModel.trim().slice(0, 120) : "";
  const relevanceInterests = typeof c.relevanceInterests === "string" ? c.relevanceInterests.trim().slice(0, 500) : "";
  // Per-repo review workspaces (repo -> workspaceId). There is no global
  // default; a legacy scalar `workspace` in the payload is ignored (clients
  // migrate it into the map themselves).
  const workspaces = {};
  if (c.workspaces && typeof c.workspaces === "object" && !Array.isArray(c.workspaces)) {
    for (const [repo, id] of Object.entries(c.workspaces)) {
      if (typeof repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(repo) && typeof id === "string" && id.length <= 120) {
        workspaces[repo] = id;
      }
    }
  }
  return { repos, user, workspaces, autoprompt, inactiveDays, relevanceModel, relevanceInterests };
}

async function readHostCfg() {
  try {
    return sanitizeCfg(JSON.parse(await readFile(HOST_CFG_FILE, "utf8")));
  } catch (e) {
    return null;
  }
}

async function writeHostCfg(cfg) {
  await writeFile(HOST_CFG_FILE, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

// ---------------------------------------------------------------- host: global PR→session bindings
// Separate file and merge-style endpoints (never whole-object replace): a
// binding is written the moment a card click creates/adopts a session, and
// every browser reads the shared map so the FIRST click on a new device
// resolves exactly instead of betting on LLM titles containing "#N".

const HOST_BIND_FILE = join(homedir(), ".dsh", "pr-board.bindings.json");
const BINDINGS_CAP = 500;

function validBindingKey(key) {
  return typeof key === "string" && /^[^/\s]+\/[^/\s]+#\d+$/.test(key) && key.length <= 160;
}

async function readHostBindings() {
  try {
    const raw = JSON.parse(await readFile(HOST_BIND_FILE, "utf8"));
    const out = {};
    if (raw && typeof raw === "object") {
      for (const [key, entry] of Object.entries(raw)) {
        if (!validBindingKey(key) || !entry || typeof entry.sid !== "string" || entry.sid.length > 120) continue;
        // Keys are canonicalized to lowercase: repo casing varies across
        // devices and case-sensitive keys split one PR into two bindings.
        const lk = key.toLowerCase();
        if (!out[lk] || (Number(entry.t) || 0) >= (out[lk].t || 0)) out[lk] = { sid: entry.sid, t: Number(entry.t) || 0 };
      }
    }
    return out;
  } catch (e) {
    return {};
  }
}

async function writeHostBindings(map) {
  await writeFile(HOST_BIND_FILE, JSON.stringify(map, null, 2) + "\n", "utf8");
}

// Merge one binding (newest wins per key) and optionally release any OTHER
// key still pointing at the same session (a session belongs to one PR).
async function mergeHostBinding(key, sid, release) {
  const map = await readHostBindings();
  key = String(key).toLowerCase();
  map[key] = { sid, t: Date.now() };
  if (release) {
    for (const k of Object.keys(map)) {
      if (k !== key && map[k].sid === sid) delete map[k];
    }
  }
  // Cap growth: drop the oldest entries beyond the limit.
  const keys = Object.keys(map);
  if (keys.length > BINDINGS_CAP) {
    keys.sort((a, b) => (map[a].t || 0) - (map[b].t || 0));
    for (const k of keys.slice(0, keys.length - BINDINGS_CAP)) delete map[k];
  }
  await writeHostBindings(map);
  return map;
}

function queryParam(req, key) {
  try {
    return new URL(req.url || "", "http://localhost").searchParams.get(key) || "";
  } catch (e) {
    return "";
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => (buf += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(buf || "{}"));
      } catch (e) {
        resolve({});
      }
    });
  });
}

export function apply(ctx) {
  // Service access for the optional model re-rank (ctx.get, never inject).
  hostCtx = ctx;
  ctx.effect(() => {
    const routes = [
      {
        kind: "exact",
        path: "/api/pr-board/bindings",
        handler: (req, res) => {
          if (req.method === "GET") {
            readHostBindings().then((bindings) => json(res, 200, { ok: true, bindings }), (e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
            return;
          }
          if (req.method !== "POST") return json(res, 405, { ok: false, error: "method-not-allowed" });
          readBody(req).then(async (body) => {
            const key = body && body.key;
            const sid = body && body.sid;
            // sid === "" is a DELETE: the bound session is gone or archived
            // and the stale entry must not haunt every other browser.
            if (!validBindingKey(key) || typeof sid !== "string" || sid.length > 120) {
              return json(res, 400, { ok: false, error: "invalid binding" });
            }
            try {
              if (sid === "") {
                const map = await readHostBindings();
                delete map[String(key).toLowerCase()];
                await writeHostBindings(map);
              } else {
                await mergeHostBinding(key, sid, body.release === true);
              }
              json(res, 200, { ok: true });
            } catch (e) {
              json(res, 500, { ok: false, error: "binding write failed: " + String((e && e.message) || e) });
            }
          });
        },
      },
      {
        kind: "exact",
        path: "/api/pr-board/config",
        handler: (req, res) => {
          if (req.method === "GET") {
            readHostCfg().then((cfg) => json(res, 200, { ok: true, config: cfg }), (e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
            return;
          }
          if (req.method !== "POST") return json(res, 405, { ok: false, error: "method-not-allowed" });
          readBody(req).then(async (body) => {
            const cfg = sanitizeCfg(body);
            if (!cfg) return json(res, 400, { ok: false, error: "invalid config" });
            try {
              await writeHostCfg(cfg);
              json(res, 200, { ok: true });
            } catch (e) {
              json(res, 500, { ok: false, error: "config write failed: " + String((e && e.message) || e) });
            }
          });
        },
      },
      {
        kind: "exact",
        path: "/api/pr-board/data",
        handler: (req, res) => {
          if (req.method !== "GET") return json(res, 405, { ok: false, error: "method-not-allowed" });
          const repos = queryParam(req, "repos").split(",").map((r) => r.trim()).filter(Boolean);
          if (!repos.length) {
            return json(res, 400, { ok: false, error: "No repositories configured: add one via + in the sidebar widget" });
          }
          const fresh = queryParam(req, "fresh") === "1";
          const daysRaw = parseInt(queryParam(req, "days"), 10);
          const days = Number.isFinite(daysRaw) ? daysRaw : 30;
          resolveUser(queryParam(req, "user"))
            .then((me) => boardDataMulti(repos, me, fresh, days))
            .then((v) => json(res, 200, v), (e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
        },
      },
      {
        kind: "exact",
        path: "/api/pr-board/watch",
        handler: (req, res) => {
          if (req.method !== "POST") return json(res, 405, { ok: false, error: "method-not-allowed" });
          readBody(req).then(async (body) => {
            const repo = body.repo || "";
            const number = parseInt(body.number, 10);
            const me = body.user || "";
            if (!/^[^/]+\/[^/]+$/.test(repo) || !number || !me) return json(res, 400, { ok: false, error: "missing parameters" });
            const r = await gh(["api", "-X", "POST", `repos/${repo}/pulls/${number}/requested_reviewers`, "-f", `reviewers[]=${me}`]);
            if (!r.ok) return json(res, 200, { ok: false, error: ghError(r) });
            for (const key of [...cache.keys()]) if (key.startsWith(repo + "#" + me + "#")) cache.delete(key);
            json(res, 200, { ok: true });
          });
        },
      },
      {
        // Rank an arbitrary (history, inbox) pair with the same model call the
        // board uses. Serves the offline backtest (scripts/backtest-relevance.mjs
        // --llm), which has no provider credentials of its own.
        kind: "exact",
        path: "/api/pr-board/relevance",
        handler: (req, res) => {
          if (req.method !== "POST") return json(res, 405, { ok: false, error: "method-not-allowed" });
          readBody(req).then(async (body) => {
            const llm = hostCtx && hostCtx.get && hostCtx.get("llm");
            if (!llm) return json(res, 503, { ok: false, error: "llm service unavailable" });
            const cfg = (await readHostCfg().catch(() => null)) || {};
            if (/^off$/i.test(String(cfg.relevanceModel || "").trim())) return json(res, 503, { ok: false, error: "relevance ranking is off" });
            const history = (Array.isArray(body.history) ? body.history : []).filter((h) => h && Number.isFinite(Number(h.number))).slice(0, 100);
            const inbox = (Array.isArray(body.inbox) ? body.inbox : []).filter((c) => c && Number.isFinite(Number(c.number))).slice(0, 150);
            if (!history.length || !inbox.length) return json(res, 400, { ok: false, error: "history and inbox must both be non-empty" });
            const route = await resolveLlmRoute(llm, cfg.relevanceModel);
            if (!route) return json(res, 503, { ok: false, error: "no model route available" });
            try {
              const ranking = await runRerank(llm, route, history, inbox, typeof body.interests === "string" ? body.interests.slice(0, 500) : "", String(body.user || ""));
              if (!ranking) return json(res, 502, { ok: false, error: "model returned no usable ranking" });
              json(res, 200, { ok: true, model: route.provider + "/" + route.model, ranking: [...ranking.entries()].map(([n, r]) => ({ n, s: r.s, w: r.w })) });
            } catch (e) {
              json(res, 502, { ok: false, error: String((e && e.message) || e) });
            }
          });
        },
      },
    ];
    const disposers = routes.map((route) => ctx.webServer.register(route));
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, "pr-board: routes");
}
