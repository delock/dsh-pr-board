// "Waiting on me" priority — pure scoring, no I/O.
// ---------------------------------------------------------------
// Which waiting PR to look at first. Weights come from a pairwise backtest
// of the reviewer's real handling order (scripts/backtest-priority.mjs, 2808
// overlapping episodes on deepspeedai/DeepSpeed): the author's recent
// activity and "no other maintainer has engaged" were the strongest single
// signals (~75% concordance), reason urgency ~70%, small size ~62%; author
// affinity was a coin flip and waiting time was strongly anti-correlated
// (long-waiting items are the stuck ones, not the preferred ones), so wait
// time is deliberately NOT a main term. CI/mergeable/draft gates are not in
// the backtest (history unavailable) but explain the stuck backlog.

export const REASON_URGENCY = {
  "re-request": 1.0,
  "author-responded": 0.85,
  "review-requested": 0.55,
  "new-commits-after-approve": 0.3,
};

export const W = { activity: 0.4, urgency: 0.25, small: 0.2, solo: 0.15 };
export const ACTIVITY_HALF_LIFE_H = 36; // exp(-h/36): 1d → .51, 3d → .13, 7d → .01
export const SIZE_SCALE_LINES = 1500;

export function agoText(ms) {
  if (!(ms >= 0)) return "";
  const h = ms / 3600000;
  if (h < 1) return Math.max(1, Math.round(h * 60)) + "m";
  if (h < 48) return Math.round(h) + "h";
  return Math.round(h / 24) + "d";
}

// f: { reason, lastActionTs, nowMs, lines, othersEngaged, ci, mergeable, isDraft }
export function priorityScore(f) {
  const now = f.nowMs || Date.now();
  const hours = f.lastActionTs > 0 ? Math.max(0, (now - f.lastActionTs) / 3600000) : 24 * 30;
  const activity = Math.exp(-hours / ACTIVITY_HALF_LIFE_H);
  const urgency = REASON_URGENCY[f.reason] != null ? REASON_URGENCY[f.reason] : 0.5;
  const lines = typeof f.lines === "number" && isFinite(f.lines) ? f.lines : null;
  const small = lines == null ? 0.5 : 1 - Math.min(1, Math.log1p(Math.max(0, lines)) / Math.log1p(SIZE_SCALE_LINES));
  const solo = f.othersEngaged ? 0 : 1;
  const raw = W.activity * activity + W.urgency * urgency + W.small * small + W.solo * solo;

  const gates = [];
  let gate = 1;
  if (f.ci === "FAILURE" || f.ci === "ERROR") { gate *= 0.6; gates.push("CI red"); }
  else if (f.ci === "PENDING") { gate *= 0.85; gates.push("CI running"); }
  if (f.mergeable === "CONFLICTING") { gate *= 0.6; gates.push("conflicts"); }
  if (f.isDraft) { gate *= 0.5; gates.push("draft"); }

  const why = [];
  if (hours < 24 * 30) why.push("author active " + agoText(now - f.lastActionTs) + " ago");
  const reasonText = { "re-request": "re-requested after changes", "author-responded": "author replied", "review-requested": "review requested", "new-commits-after-approve": "new commits after your approval" }[f.reason];
  if (reasonText) why.push(reasonText);
  if (lines != null) why.push((lines <= 200 ? "small" : lines >= 1000 ? "large" : "medium") + " (" + lines + " lines)");
  why.push(f.othersEngaged ? "another maintainer already reviewed" : "no other maintainer on it yet");
  for (const g of gates) why.push(g);

  return {
    score: Math.round(100 * raw * gate),
    parts: { activity: round2(activity), urgency, small: round2(small), solo, gate: round2(gate) },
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
