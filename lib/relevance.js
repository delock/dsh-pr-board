// Inbox relevance — pure scoring helpers, no I/O.
// ---------------------------------------------------------------
// Two layers, same data:
//   1. baseline  deterministic author-affinity score derived from the PRs I
//      recently reviewed/commented on (zero cost, instant, always available,
//      and the fallback when the model is unavailable or fails).
//   2. rerank    one batched model call per (repo, inbox-set) that scores the
//      whole Inbox at once from titles/authors plus my explicit topics. It is
//      cached by content hash so an unchanged Inbox never re-bills, and every
//      failure degrades silently back to the baseline.
// Both layers write the same shape onto inbox cards:
//   card.relevance = { score: 0..1, why: string, source: "baseline"|"llm", base?: 0..1 }

// Decay of one reviewed PR toward an author's affinity: weight exp(-days/τ).
export const AFFINITY_TAU_DAYS = 30;
// Saturation: affinity = 1 - exp(-k * decayedCount). 1 recent PR → 0.39,
// 3 → 0.78, 6 → 0.95, so a frequent author ranks high without letting one
// prolific contributor crowd out everyone else.
export const AFFINITY_K = 0.5;
export const RERANK_TTL_MS = 6 * 3600 * 1000;
export const RERANK_HISTORY_CAP = 40;
export const RERANK_MAX_TOKENS = 6000;
export const RERANK_TIMEOUT_MS = 60000;

export function lower(login) {
  return String(login || "").trim().toLowerCase();
}

// Search-API items carry `author: { login }`, cards carry a plain string.
export function loginOf(author) {
  if (!author) return "";
  return typeof author === "string" ? author : String(author.login || "");
}

export function isBotLogin(login) {
  return !login || /\[bot\]$/i.test(login) || login === "github-actions";
}

// Days between an ISO timestamp and nowMs; null when unparseable.
export function daysSince(iso, nowMs) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, (nowMs - t) / 86400000) : null;
}

// authorLower -> { count, decayed, lastDays, titles[] } over my review history.
// `history` items: { number, title, author, updatedAt }. An item whose author
// is me or a bot teaches nothing about anyone else and is skipped.
export function authorAffinityMap(history, me, nowMs) {
  const out = new Map();
  for (const h of history || []) {
    const a = lower(loginOf(h.author));
    if (!a || isBotLogin(a) || a === lower(me)) continue;
    const d = daysSince(h.updatedAt, nowMs);
    if (d == null) continue;
    let e = out.get(a);
    if (!e) { e = { count: 0, decayed: 0, lastDays: d, numbers: [] }; out.set(a, e); }
    e.count++;
    e.decayed += Math.exp(-d / AFFINITY_TAU_DAYS);
    e.lastDays = Math.min(e.lastDays, d);
    if (e.numbers.length < 3) e.numbers.push(h.number);
  }
  return out;
}

export function affinityScore(entry) {
  return entry ? 1 - Math.exp(-AFFINITY_K * entry.decayed) : 0;
}

export function agoShort(days) {
  if (days == null) return "";
  if (days < 1 / 24) return Math.max(1, Math.round(days * 24 * 60)) + "m";
  if (days < 1) return Math.round(days * 24) + "h";
  if (days < 14) return Math.round(days) + "d";
  if (days < 60) return Math.round(days / 7) + "w";
  return Math.round(days / 30) + "mo";
}

// Deterministic baseline. Mutates inbox cards in place; cards with no signal
// are left untouched (the client reads a missing `relevance` as score 0 and
// keeps them newest-first among themselves).
export function baselineRelevance(inbox, history, me, nowMs) {
  const aff = authorAffinityMap(history, me, nowMs);
  const t = nowMs || Date.now();
  for (const c of inbox || []) {
    const a = lower(c.author);
    const e = a && aff.get(a);
    const s = affinityScore(e);
    if (!e || s <= 0.01) { delete c.relevance; continue; }
    c.relevance = {
      score: Math.round(s * 100) / 100,
      why: "@" + c.author + ": you reviewed " + e.count + " of their PRs (last " + agoShort(e.lastDays) + " ago)",
      source: "baseline",
    };
  }
  return inbox;
}

// Content hash of everything that influences the ranking. Pure JS (FNV-1a, two
// seeds) so it runs anywhere without node:crypto.
export function rerankHash(history, inbox, interests, route) {
  const lines = [];
  for (const h of [...(history || [])].sort((a, b) => a.number - b.number)) lines.push("h|" + h.number + "|" + lower(loginOf(h.author)));
  for (const c of [...(inbox || [])].sort((a, b) => a.number - b.number)) lines.push("i|" + c.number + "|" + c.title + "|" + lower(c.author) + "|" + (c.isDraft ? "d" : ""));
  lines.push("t|" + String(interests || "").trim().toLowerCase());
  lines.push("r|" + (route ? route.provider + "/" + route.model : ""));
  const s = lines.join("\n");
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(36) + "-" + (h2 >>> 0).toString(36);
}

export function titleOf(p) {
  return String(p.title || "").replace(/\s+/g, " ").trim().slice(0, 140);
}

// One prompt for the whole Inbox. Newest history first so the model sees my
// current focus before older work.
export function buildRerankPrompt(history, inbox, interests, me, nowMs) {
  const t = nowMs || Date.now();
  const hist = [...(history || [])]
    .filter((h) => !isBotLogin(loginOf(h.author)) && lower(loginOf(h.author)) !== lower(me))
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
    .slice(0, RERANK_HISTORY_CAP);
  const histLines = hist.map((h) => "#" + h.number + " " + titleOf(h) + " — @" + loginOf(h.author) + " — " + (h.state === "merged" ? "merged" : "open") + ", active " + agoShort(daysSince(h.updatedAt, t)) + " ago");
  const inboxLines = (inbox || []).map((c) => "#" + c.number + " " + titleOf(c) + " — @" + (c.author || "?") + " — opened " + agoShort(daysSince(c.when, t)) + " ago" + (c.isDraft ? " — draft" : ""));
  const system =
    "You triage a maintainer's pull-request inbox. Using ONLY the PRs they recently reviewed or commented on " +
    "and the topics they named, estimate how likely they are to care about each inbox PR. " +
    "Favour same-topic work and authors whose PRs they keep reviewing; be consistent across similar titles. " +
    "Respond with strict JSON only — no markdown, no commentary.";
  const user =
    "## PRs I recently reviewed or commented on (newest first)\n" + (histLines.length ? histLines.join("\n") : "(none)") + "\n\n" +
    "## Topics I care about" + (interests && interests.trim() ? "" : " (unspecified)") + "\n" + (interests && interests.trim() ? String(interests).trim().slice(0, 500) : "-") + "\n\n" +
    "## Inbox: open PRs I have not touched\n" + inboxLines.join("\n") + "\n\n" +
    "Return a JSON array with exactly one object per inbox PR, nothing else:\n" +
    '[{"n": <PR number>, "s": <integer 0-100>, "w": "<reason, max 12 words>"}]\n' +
    "Scale: 80-100 clearly my area (same topic as reviewed PRs, or an author I review repeatedly); " +
    "50-79 related; 20-49 unfamiliar but plausible; 0-19 clearly outside my area. " +
    "Every inbox PR appears exactly once; order by score descending.";
  return { system, user, historyUsed: hist.length };
}

// Tolerant strict-JSON read: accepts a bare array or one wrapped in fences;
// validates each entry against the inbox and ignores unknown numbers.
// Returns Map number -> { s: 0..1, w } or null when nothing usable parsed.
export function parseLlmRanking(text, inbox) {
  const raw = String(text || "");
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  let arr;
  try { arr = JSON.parse(raw.slice(start, end + 1)); } catch (e) { return null; }
  if (!Array.isArray(arr)) return null;
  const known = new Set((inbox || []).map((c) => c.number));
  const out = new Map();
  for (const e of arr) {
    if (!e || typeof e !== "object") continue;
    const n = Number(e.n);
    if (!known.has(n) || out.has(n)) continue;
    let s = Number(e.s);
    if (!Number.isFinite(s)) continue;
    s = Math.min(100, Math.max(0, s)) / 100;
    const w = String(e.w == null ? "" : e.w).replace(/\s+/g, " ").trim().slice(0, 120);
    out.set(n, { s, w });
  }
  return out.size ? out : null;
}

// Fold a model ranking into the cards. Final score = max(heuristic, model):
// a frequent author stays high even when the model calls the topic
// "unrelated" (maintainers review docs and CI too), while a new author rises
// on topic alone — the two failure modes the backtest exposed. Cards the
// model skipped keep their baseline score.
export function mergeRerank(inbox, ranking, model) {
  for (const c of inbox || []) {
    const r = ranking.get(c.number);
    const base = c.relevance && typeof c.relevance.score === "number" ? c.relevance.score : 0;
    if (r) {
      const score = Math.max(base, r.s);
      c.relevance = { score: Math.round(score * 100) / 100, why: r.w || "ranked by model", source: "llm", base, llmScore: Math.round(r.s * 100) / 100, model: model || "" };
    } else if (c.relevance) {
      c.relevance.source = "baseline";
    }
  }
  return inbox;
}

// Sort helper shared with the backtest: score desc, then newest first.
export function byRelevance(nowMs) {
  return (a, b) => {
    const sa = (a.relevance && a.relevance.score) || 0;
    const sb = (b.relevance && b.relevance.score) || 0;
    if (sb !== sa) return sb - sa;
    return (b.whenTs || 0) - (a.whenTs || 0);
  };
}
