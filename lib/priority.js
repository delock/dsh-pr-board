// "Waiting on me" priority — pure scoring, no I/O.
// ---------------------------------------------------------------
// Design principle (owner's rule): an action that REMOVES an item from this
// column is worth more than one that merely answers the loudest ping, because
// shrinking the queue is what buys back focus. So the main term is how
// little stands between me and closing the item — the lines pushed since my
// last review (or the whole PR the first time), CI green, mergeable — and
// the social signals (author active, reason, no other maintainer) are
// secondary. Weights were sanity-checked against the handling-order backtest
// (scripts/backtest-priority.mjs): author recency 74%, no other maintainer
// 76%, reason urgency 70%, small size 62%, FIFO 27% — long-waiting items were
// the stuck ones, so wait time is not a term; CI/conflict/draft gates cover
// that backlog.

export const REASON_URGENCY = {
  "re-request": 1.0,
  "author-responded": 0.85,
  "review-requested": 0.55,
  "new-commits-after-approve": 0.3,
};

// clearable: how little it takes to remove the item (lines since my last
//            action, CI green, mergeable, not draft)
// activity:  the author is around, so closing it now closes the loop
// urgency:   why it is waiting on me
// solo:      nobody else will clear it for me
export const W = { clearable: 0.45, activity: 0.2, urgency: 0.15, solo: 0.2 };
export const ACTIVITY_HALF_LIFE_H = 36; // exp(-h/36): 1d → .51, 3d → .13, 7d → .01
export const SIZE_SCALE_LINES = 1500;
export const QUICK_LINES = 150; // "clears in minutes" threshold for the tooltip

export function agoText(ms) {
  if (!(ms >= 0)) return "";
  const h = ms / 3600000;
  if (h < 1) return Math.max(1, Math.round(h * 60)) + "m";
  if (h < 48) return Math.round(h) + "h";
  return Math.round(h / 24) + "d";
}

// f: { reason, lastActionTs, nowMs, lines, linesToRead, othersEngaged, ci, mergeable, isDraft }
//   lines      — total PR size (fallback when the increment is unknown)
//   linesToRead — lines pushed since my last action; null when unknown
export function priorityScore(f) {
  const now = f.nowMs || Date.now();
  const hours = f.lastActionTs > 0 ? Math.max(0, (now - f.lastActionTs) / 3600000) : 24 * 30;
  const activity = Math.exp(-hours / ACTIVITY_HALF_LIFE_H);
  const urgency = REASON_URGENCY[f.reason] != null ? REASON_URGENCY[f.reason] : 0.5;

  const total = typeof f.lines === "number" && isFinite(f.lines) ? f.lines : null;
  const toRead = typeof f.linesToRead === "number" && isFinite(f.linesToRead) ? f.linesToRead : total;
  const clearable = toRead == null ? 0.5 : 1 - Math.min(1, Math.log1p(Math.max(0, toRead)) / Math.log1p(SIZE_SCALE_LINES));
  const solo = f.othersEngaged ? 0 : 1;
  const raw = W.clearable * clearable + W.activity * activity + W.urgency * urgency + W.solo * solo;

  const gates = [];
  let gate = 1;
  if (f.ci === "FAILURE" || f.ci === "ERROR") { gate *= 0.6; gates.push("CI red"); }
  else if (f.ci === "PENDING") { gate *= 0.85; gates.push("CI running"); }
  if (f.mergeable === "CONFLICTING") { gate *= 0.6; gates.push("conflicts"); }
  if (f.isDraft) { gate *= 0.5; gates.push("draft"); }

  const why = [];
  if (toRead != null) {
    const kind = toRead === total ? "whole PR" : "since your last review";
    why.push((toRead <= QUICK_LINES ? "quick to clear" : toRead >= 1000 ? "long to clear" : "moderate") + " · " + toRead + " lines " + kind);
  } else {
    why.push("size unknown");
  }
  if (hours < 24 * 30) why.push("author active " + agoText(now - f.lastActionTs) + " ago");
  const reasonText = { "re-request": "re-requested after changes", "author-responded": "author replied", "review-requested": "review requested", "new-commits-after-approve": "new commits after your approval" }[f.reason];
  if (reasonText) why.push(reasonText);
  why.push(f.othersEngaged ? "another maintainer already reviewed" : "no other maintainer on it yet");
  for (const g of gates) why.push(g);

  return {
    score: Math.round(100 * raw * gate),
    parts: { clearable: round2(clearable), activity: round2(activity), urgency, solo, gate: round2(gate) },
    linesToRead: toRead,
    why,
  };
}

function round2(v) { return Math.round(v * 100) / 100; }

// Sort: score desc, then most recently active first.
export function byPriority(a, b) {
  const sa = (a.priority && a.priority.score) || 0;
  const sb = (b.priority && b.priority.score) || 0;
  if (sb !== sa) return sb - sa;
  return (b.whenTs || 0) - (a.whenTs || 0);
}

// Sum of additions+deletions over the PR's recent commits pushed after
// `sinceTs`. Returns null when no commit list is available so the caller can
// fall back to the whole-PR size.
export function linesSince(commitSizes, sinceTs) {
  const nodes = commitSizes && Array.isArray(commitSizes.nodes) ? commitSizes.nodes : null;
  if (!nodes) return null;
  let lines = 0, parsed = 0;
  for (const n of nodes) {
    const c = n && n.commit;
    const at = c ? Date.parse(c.committedDate) : NaN;
    if (!c || !Number.isFinite(at)) continue;
    parsed++;
    if (at <= sinceTs) continue;
    lines += (Number(c.additions) || 0) + (Number(c.deletions) || 0);
  }
  // No readable commit at all → unknown (caller falls back to the whole PR);
  // readable commits but none after `sinceTs` → genuinely nothing new.
  return parsed ? lines : null;
}
