// dsh-pr-board client plugin — the browser half of the PR board.
// --------------------------------------------------------------
// Registered through window.__ModuleLoader__ (same contract as every client
// plugin): the factory returns module.exports carrying { name, inject, apply }.
// inject lists SERVICE names ("sessions", "workspaces"), resolved once the
// providing packages materialize. apply(ctx) receives the client root context.
//
// What changed vs the old index-inject script: this bundle is a first-class
// GUI module. ctx.sessions / ctx.workspaces give it the ability to find, open
// and create review conversations, so clicking a PR card jumps into the
// matching session (matched by the "review owner/repo#N" title convention,
// remembered via rename on creation) instead of opening GitHub. GitHub stays
// available through the per-card ↗ button. Visuals are unchanged on purpose.
(function () {
  var CSS_TEXT = `
#pr-board-widget{flex:none;margin-top:8px;padding:8px 2px 2px;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);font-size:12px;color:inherit;min-width:0;cursor:pointer}
#pr-board-widget .pbw-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:5px;font-weight:600;gap:6px}
/* Rail mode: the sidebar collapses to a ~56px icon rail (padding 18px 10px on
   its root), where the wide layout — repo names, kind labels, four number
   columns — is simply clipped. Mirror what the host's own controls do there:
   degrade to one 36x36 icon button carrying a badge with the total count of
   items awaiting MY move, and let the click open the full board. */
#pr-board-widget.pbw-rail{padding:8px 0 2px;margin-top:6px;display:flex;justify-content:center}
#pr-board-widget.pbw-rail .pbw-head{display:none}
#pr-board-widget.pbw-rail .pbw-railbtn{display:inline-flex}
/* Rail hover panel: reuse the very list the expanded widget renders, so what
   is shown here can never drift from the expanded face. The rail clips its
   children (the host's regionArea sets overflow:hidden), hence position:fixed
   with JS-assigned coordinates rather than an absolutely positioned child. */
#pr-board-widget.pbw-rail .pbw-list{position:fixed;z-index:2147482500;display:none;min-width:250px;max-width:340px;max-height:70vh;overflow:auto;padding:10px 12px;border-radius:10px;background:var(--dsw-specific-sidebar-fill,#1c2129);color:var(--dsw-alias-label-primary,#d7dde5);box-shadow:0 8px 30px rgba(0,0,0,.45);border:1px solid color-mix(in srgb,currentColor 14%,transparent)}
#pr-board-widget.pbw-rail.pbw-hover .pbw-list{display:flex}
#pr-board-widget.pbw-rail .pbw-list::before{content:attr(data-pbw-title);display:block;margin-bottom:6px;font-weight:600;opacity:.7}
#pr-board-widget .pbw-railbtn{position:relative;display:none;width:36px;height:36px;align-items:center;justify-content:center;border-radius:50%;color:inherit;cursor:pointer}
#pr-board-widget .pbw-railbtn:hover{background:color-mix(in srgb,currentColor 12%,transparent)}
#pr-board-widget .pbw-railbtn svg{width:18px;height:18px;flex:none;pointer-events:none}
#pr-board-widget .pbw-railbadge{position:absolute;top:1px;right:0;min-width:15px;height:15px;padding:0 4px;box-sizing:border-box;border-radius:8px;background:#ef4444;color:#fff;font-size:10px;font-weight:700;line-height:15px;text-align:center;pointer-events:none}
#pr-board-widget .pbw-railbadge[hidden]{display:none}
#pr-board-widget .pbw-chip{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:8px;font-size:11px;font-weight:600;background:color-mix(in srgb,currentColor 10%,transparent)}
#pr-board-widget .pbw-chip b{font-weight:700}
#pr-board-widget .pbw-chip.me b{color:#60a5fa}
#pr-board-widget .pbw-chip.author b{color:#fbbf24}
#pr-board-widget .pbw-chip.ready b{color:#34d399}
#pr-board-widget .pbw-add{flex:none;width:18px;height:18px;line-height:16px;text-align:center;padding:0;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:6px;background:transparent;color:inherit;font-size:13px;font-weight:700;cursor:pointer}
#pr-board-widget .pbw-add:hover{background:color-mix(in srgb,currentColor 15%,transparent)}
#pr-board-widget .pbw-list{display:flex;flex-direction:column;gap:3px}
#pr-board-widget .pbw-repo{display:flex;align-items:center;gap:4px;min-width:0;padding:1px 0;border-radius:6px}
#pr-board-widget .pbw-repo:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
#pr-board-widget .pbw-repo .pbw-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
#pr-board-widget .pbw-repo .pbw-chip{flex:none;min-width:16px;justify-content:center;padding:1px 4px;font-weight:700}
#pr-board-widget .pbw-repo .pbw-chip.me{color:#60a5fa}
#pr-board-widget .pbw-repo .pbw-chip.author{color:#fbbf24}
#pr-board-widget .pbw-repo .pbw-chip.ready{color:#34d399}
#pr-board-widget .pbw-repo .pbw-chip.inbox{color:#c4b5fd}
/* Two-row repo block: name column | kind-label column (right-aligned, hugs
   the numbers) | four number columns. The issue row's numbers land in the
   same columns as the PR row's, so me/reporter sit directly under their PR
   counterparts, and both kind labels share one right edge. */
#pr-board-widget .pbw-rblock{display:grid;grid-template-columns:minmax(0,1fr) auto repeat(4,minmax(17px,auto));gap:2px 4px;padding:1px 0;border-radius:6px;align-items:center}
#pr-board-widget .pbw-rblock:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
#pr-board-widget .pbw-rblock .pbw-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
#pr-board-widget .pbw-rblock .pbw-kind{grid-column:2;justify-self:end;font-size:9px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;opacity:.55;white-space:nowrap}
#pr-board-widget .pbw-rblock .pbw-kind.pbw-kind-iss{grid-row:2}
/* Issue numbers are EXPLICITLY placed: sparse auto-flow keeps its cursor at
   the end of row 1, so after the explicitly placed label the two auto cells
   would land in row 2 columns 1-2 (left of / under the label) — the exact
   misplacement this fixes. */
#pr-board-widget .pbw-rblock .pbw-ic1{grid-row:2;grid-column:3}
#pr-board-widget .pbw-rblock .pbw-ic2{grid-row:2;grid-column:4}
#pr-board-widget .pbw-rblock .pbw-ic3{grid-row:2;grid-column:6}
#pr-board-widget .pbw-rblock .pbw-cell{display:inline-flex;justify-content:center;min-width:17px;padding:1px 4px;border-radius:8px;font-size:11px;font-weight:700;background:color-mix(in srgb,currentColor 10%,transparent)}
#pr-board-widget .pbw-rblock .pbw-cell.me{color:#60a5fa}
#pr-board-widget .pbw-rblock .pbw-cell.author{color:#fbbf24}
#pr-board-widget .pbw-rblock .pbw-cell.ready{color:#34d399}
#pr-board-widget .pbw-rblock .pbw-cell.inbox{color:#c4b5fd}
#pr-board-widget.pbw-pulse{animation:pbw-flash 1.2s 3}
@keyframes pbw-flash{50%{background:color-mix(in srgb,#60a5fa 25%,transparent)}}
#pr-board-overlay{position:fixed;inset:0;z-index:2147483000;display:none;background:color-mix(in srgb,#000000 62%,transparent);backdrop-filter:blur(3px)}
#pr-board-overlay.pb-show{display:flex;flex-direction:column}
#pr-board-overlay .pbo-head{display:flex;align-items:center;gap:10px;padding:12px 18px;color:#fff;background:#161b22;flex:none}
#pr-board-overlay .pbo-title{font-size:15px;font-weight:700}
#pr-board-overlay .pbo-sub{font-size:12px;opacity:.65;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pr-board-overlay .pbo-spacer{flex:1}
#pr-board-overlay .pbo-tabs{display:flex;gap:6px;align-items:center;padding:8px 14px 0;flex-wrap:wrap;flex:none}
#pr-board-overlay .pbo-tab{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.05);color:rgba(255,255,255,.75);font-size:12px;font-weight:600;cursor:pointer;max-width:220px}
#pr-board-overlay .pbo-tab:hover{background:rgba(255,255,255,.12);color:#fff}
#pr-board-overlay .pbo-tab.pb-active{background:rgba(31,111,235,.35);border-color:rgba(96,165,250,.5);color:#fff}
#pr-board-overlay .pbo-tab .pbo-tab-x{display:none;font-style:normal;font-size:13px;line-height:1;opacity:.7;padding:0 1px}
#pr-board-overlay .pbo-tab:hover .pbo-tab-x{display:inline-block}
#pr-board-overlay .pbo-tab .pbo-tab-x:hover{opacity:1;color:#fca5a5}
#pr-board-overlay .pbo-tab-add{border-style:dashed;padding:3px 12px;font-weight:700}
#pr-board-overlay select,#pr-board-overlay .pbo-btn{padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);color:#fff;font-size:12px;cursor:pointer}
#pr-board-overlay .pbo-dwrap{display:inline-flex;align-items:center;gap:3px;font-size:12px;color:rgba(255,255,255,.75)}
#pr-board-overlay .pbo-dwrap input{width:48px;padding:4px 6px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);color:#fff;font-size:12px}
#pr-board-overlay .pbo-btn:hover{background:rgba(255,255,255,.18)}
#pr-board-overlay .pbo-body{flex:1;overflow:auto;display:grid;gap:10px;padding:12px 14px;grid-template-columns:repeat(5,minmax(230px,1fr));align-content:start;align-items:start}
/* Narrow widths: keep the five columns on ONE row at fixed width and pan
   horizontally — one-finger swipe on touch, drag-to-pan (grab cursor) or
   shift+wheel with a mouse. Columns never wrap below their usable width. */
@media (max-width:1270px){
  #pr-board-overlay .pbo-body{grid-template-columns:repeat(5,minmax(250px,320px));overflow-x:auto;cursor:grab}
  #pr-board-overlay .pbo-body.pbw-panning{cursor:grabbing;user-select:none;-webkit-user-select:none}
}
#pr-board-overlay .pbo-col{display:flex;flex-direction:column;gap:8px;min-width:0}
#pr-board-overlay .pbo-col-head{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:#fff;padding:2px 4px;flex:none}
#pr-board-overlay .pbo-col-head .pbo-count{font-size:11px;opacity:.7;font-weight:600}
#pr-board-overlay .pbo-sort{margin-left:auto;padding:1px 8px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);color:#fff;font-size:11px;cursor:pointer;flex:none}
#pr-board-overlay .pbo-sort:hover{background:rgba(255,255,255,.18)}
#pr-board-overlay .pbo-col-head i{width:8px;height:8px;border-radius:50%;flex:none}
/* Inbox triage controls ride INSIDE the Inbox header row, right-aligned after
   "Inbox <n>", so they cost no vertical space at all. They are sized to the
   header's existing content height (a checkbox plus two 17px fields, against
   the 18px sort button other headers already carry), which keeps every
   column's header — and therefore every column's first card — on one line. */
#pr-board-overlay .pbo-col-head .pbo-col-filter{display:flex;align-items:center;gap:4px;flex:1 1 auto;min-width:0;margin-left:auto}
#pr-board-overlay .pbo-f-check{display:inline-flex;align-items:center;gap:2px;flex:none;font-size:10.5px;font-weight:600;color:rgba(255,255,255,.78);cursor:pointer;user-select:none;white-space:nowrap}
#pr-board-overlay .pbo-f-check input{width:11px;height:11px;margin:0;padding:0;accent-color:#c4b5fd;cursor:pointer}
#pr-board-overlay .pbo-f-input{flex:1 1 0;min-width:0;box-sizing:border-box;height:17px;padding:0 5px;border-radius:5px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#e6edf6;font-size:10.5px;outline:none}
#pr-board-overlay .pbo-f-input::placeholder{color:rgba(255,255,255,.34)}
#pr-board-overlay .pbo-f-input:hover{border-color:rgba(255,255,255,.26)}
#pr-board-overlay .pbo-f-input:focus{border-color:rgba(196,181,253,.6);background:rgba(196,181,253,.1)}
/* Inbox relevance score pill (shown only while "relevance" sort is on):
   0-100 estimate that I care about this PR, from the host's heuristic
   author-affinity baseline or the model re-rank. Tooltip carries the why. */
#pr-board-overlay .pbo-rel{display:inline-flex;align-items:center;gap:3px;padding:0 5px;border-radius:6px;font-size:10.5px;font-weight:700;font-variant-numeric:tabular-nums;cursor:help}
#pr-board-overlay .pbo-rel i{width:5px;height:5px;border-radius:50%;background:currentColor}
#pr-board-overlay .pbo-rel-hi{background:rgba(110,231,183,.16);color:#6ee7b7}
#pr-board-overlay .pbo-rel-mid{background:rgba(252,211,77,.16);color:#fcd34d}
#pr-board-overlay .pbo-rel-lo{background:rgba(139,148,158,.2);color:#8b949e}
#pr-board-overlay .pbo-rel-llm{box-shadow:inset 0 0 0 1px rgba(196,181,253,.35)}
#pr-board-overlay .pbo-pri{box-shadow:inset 0 0 0 1px rgba(96,165,250,.35)}
#pr-board-overlay .pbo-rel-warn{flex:none;padding:0 5px;border-radius:6px;font-size:10.5px;font-weight:700;background:rgba(251,191,36,.18);color:#fcd34d;cursor:help;white-space:nowrap}
#pr-board-overlay .pbo-col-list{display:flex;flex-direction:column;gap:8px;min-width:0}
#pr-board-overlay .pbo-count .pbo-count-of{opacity:.8}
#pr-board-overlay .pbo-card{position:relative;padding:8px 10px;border-radius:8px;background:#1c2129;color:#d7dde5;font-size:12px;line-height:1.45;cursor:pointer;border:1px solid transparent;min-width:0}
#pr-board-overlay .pbo-card:hover{border-color:rgba(255,255,255,.25);background:#232935}
#pr-board-overlay .pbo-num{font-weight:700;color:#7aa7ff;margin-right:4px;text-decoration:none;cursor:pointer}
#pr-board-overlay .pbo-card:hover .pbo-num{text-decoration:underline}
#pr-board-overlay .pbo-title-line{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;padding-right:16px;padding-left:17px}
#pr-board-overlay .pbo-meta{display:flex;gap:6px;align-items:center;margin-top:5px;opacity:.65;font-size:11px;flex-wrap:wrap}
#pr-board-overlay .pbo-reason{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(255,255,255,.1);color:#fff}
#pr-board-overlay .pbo-badge-conflict{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(239,68,68,.25);color:#fca5a5}
#pr-board-overlay .pbo-badge-cifail{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(239,68,68,.3);color:#f87171}
#pr-board-overlay .pbo-badge-cirun{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(251,191,36,.22);color:#fcd34d}
#pr-board-overlay .pbo-badge-ciqueue{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(148,163,184,.25);color:#cbd5e1}
#pr-board-overlay .pbo-badge-cipass{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(52,211,153,.2);color:#6ee7b7}
#pr-board-overlay .pbo-badge-draft{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(148,163,184,.25);color:#cbd5e1}
#pr-board-overlay .pbo-badge-partial{padding:0 6px;border-radius:6px;font-size:11px;background:rgba(251,191,36,.18);color:#fcd34d}
/* Author responsiveness tint on involved cards: colors @author directly
   instead of adding a dot glyph (green = fast, amber = few days, muted gray =
   slow / no recent public activity, orange + busy tag = GitHub Busy/OOO). */
#pr-board-overlay .pbo-author{display:inline-flex;align-items:center;gap:4px;font-weight:500}
#pr-board-overlay .pbo-act-fast{color:#6ee7b7}
#pr-board-overlay .pbo-act-moderate{color:#fcd34d}
#pr-board-overlay .pbo-act-slow{color:#8b949e}
#pr-board-overlay .pbo-act-busy{color:#fb923c}
#pr-board-overlay .pbo-act-busy-tag{font-style:normal;padding:0 4px;border-radius:4px;font-size:10px;font-weight:600;background:rgba(251,146,60,.28);color:#fdba74}
/* PR size stats (GitHub diffstat style), right end of the meta row. The red
   side carries the tuned 11.5px / +0.5px offset agreed on in the mockup
   (docs/size-mockup.html) — optical balance vs the green figures. */
#pr-board-overlay .pbo-size{margin-left:auto;display:inline-flex;align-items:baseline;gap:4px;font-size:11px;font-weight:600;white-space:nowrap;opacity:1}
#pr-board-overlay .pbo-size .pb-add{color:#3fb950}
#pr-board-overlay .pbo-size .pb-del{color:#f85149;position:relative;top:0.5px;font-size:11.5px}
#pr-board-overlay .pbo-size .pb-files{color:#8b949e;font-weight:500}
#pr-board-overlay .pbo-claim{margin-top:6px;width:100%;padding:3px 0;border-radius:6px;border:1px solid rgba(255,255,255,.2);background:rgba(125,211,252,.15);color:#bae6fd;font-size:11px;font-weight:600;cursor:pointer}
#pr-board-overlay .pbo-claim:hover{background:rgba(125,211,252,.3)}
/* pointer-events:none until hover: on touch there is no hover, and an
   invisible-but-tappable corner button hijacked card taps (tap → GitHub
   instead of the review session). */
/* Star toggle: dark outline by default, lit gold when starred. Sits left of
   the title; the title line reserves matching padding. */
#pr-board-overlay .pbo-star{position:absolute;top:3px;left:5px;width:18px;height:18px;line-height:16px;padding:0;border:none;background:transparent;font-size:14px;cursor:pointer;color:rgba(255,255,255,.22);opacity:1;pointer-events:auto}
#pr-board-overlay .pbo-star:hover{color:rgba(255,255,255,.5)}
#pr-board-overlay .pbo-star.pb-on{color:#fbbf24;text-shadow:0 0 6px rgba(251,191,36,.45)}
#pr-board-overlay .pbo-card.pb-starred{border-color:rgba(251,191,36,.45)}
#pr-board-overlay .pbo-gh{position:absolute;top:4px;right:4px;width:18px;height:18px;line-height:16px;text-align:center;padding:0;border:none;border-radius:5px;background:transparent;color:rgba(255,255,255,.4);font-size:12px;cursor:pointer;opacity:0;pointer-events:none}
#pr-board-overlay .pbo-card:hover .pbo-gh{opacity:1;pointer-events:auto}
@media (hover:none){#pr-board-overlay .pbo-gh{opacity:.45;pointer-events:auto}}
#pr-board-overlay .pbo-gh:hover{background:rgba(255,255,255,.15);color:#fff}
#pr-board-overlay .pbo-empty{padding:10px;border-radius:8px;border:1px dashed rgba(255,255,255,.15);color:rgba(255,255,255,.4);font-size:11px;text-align:center}
#pr-board-overlay .pbo-error{margin:20px auto;padding:10px 16px;border-radius:8px;background:rgba(239,68,68,.15);color:#fca5a5;font-size:13px;max-width:520px}
#pr-board-overlay .pbo-loading{color:rgba(255,255,255,.5);font-size:12px;padding:6px 4px}
#pr-board-toast{position:fixed;right:16px;bottom:16px;z-index:2147483600;display:flex;flex-direction:column;gap:8px;max-width:340px}
#pr-board-toast .pbt{padding:9px 13px;border-radius:8px;background:#1f6feb;color:#fff;font-size:12.5px;line-height:1.4;box-shadow:0 4px 14px rgba(0,0,0,.4);cursor:pointer;opacity:.97}
#pr-board-toast .pbt b{font-weight:700}
#pr-board-wspick{position:fixed;inset:0;z-index:2147483500;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5)}
#pr-board-wspick .pbw-wsbox{min-width:300px;max-width:440px;max-height:70vh;overflow:auto;padding:14px;border-radius:10px;background:#1c2129;color:#d7dde5;box-shadow:0 8px 30px rgba(0,0,0,.5)}
#pr-board-wspick .pbw-wstitle{font-size:13px;font-weight:700;margin-bottom:10px;color:#fff;word-break:break-all}
#pr-board-wspick .pbw-wsopt{padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.12);margin-bottom:6px;cursor:pointer;font-size:12.5px}
#pr-board-wspick .pbw-wsopt:hover{background:rgba(96,165,250,.18);border-color:rgba(96,165,250,.4)}
#pr-board-wspick .pbw-wsnew{border-style:dashed;color:#bae6fd}
#pr-board-wspick .pbw-wsnote{font-size:11.5px;opacity:.6;padding:4px 2px}
#pr-board-wspick .pbw-wscancel{cursor:pointer;margin-top:6px}
#pr-board-wspick .pbw-wscancel:hover{opacity:1;text-decoration:underline}
`;

  var name = "pr-board";
  // uiWorkspace must be DECLARED, not just fetched: post-split hosts wrap
  // third-party ctx in a whitelisting proxy that rejects undeclared services
  // (ctx.get is gated the same way), and session creation lives only there
  // (connectWorkspace). Official bundles declare it for the same reason.
  var inject = ["sessions", "workspaces", "uiWorkspace"];

  // ---------------------------------------------------------------- frontend

  var CTX = null;

  var CFG_KEY = "prboard.cfg", LAST_KEY = "prboard.last", BIND_KEY = "prboard.sessions";
  var DEFAULTS = { repos: [], user: "", workspaces: {}, autoprompt: true, inactiveDays: 30, relevanceModel: "", relevanceInterests: "", interval: 5, sort: { waiting_me: "new", waiting_author: "new" }, inbox: { drafts: true, author: "", keyword: "", relevance: false }, issueInbox: { author: "", keyword: "" }, stars: {} };
  var COLS = [
    { key: "waiting_me", name: "Waiting on me", color: "#60a5fa" },
    { key: "waiting_author", name: "Waiting on author", color: "#fbbf24" },
    { key: "ready_merge", name: "Ready to merge", color: "#34d399" },
    { key: "merged", name: "Merged", color: "#94a3b8" },
    { key: "inbox", name: "Inbox", color: "#c4b5fd" }
  ];
  var REASONS = {
    "review-requested": "Review requested",
    "re-request": "Re-requested",
    "author-responded": "Author responded",
    "new-commits-after-approve": "New commits after approval",
    "changes-requested": "Changes requested",
    "changes-requested-other": "Another maintainer requested changes",
    "awaiting-author": "Awaiting author",
    "conflict": "Approved but conflicting",
    "draft": "Approved but draft",
    "merge-queue": "In merge queue",
    "queue-checks-awaiting": "Merge queue: checks not started (approve the run?)",
    "queue-checks-failed": "Merge queue: checks failed",
    "auto-merge": "Auto-merge armed",
    "auto-merge-blocked": "Auto-merge blocked (failing checks / branch)"
  };
  // Issue board: support-queue vocabulary plus an Inbox column for triage
  // (newest open issues with author/keyword filters — no merge machinery).
  var ISS_COLS = [
    { key: "waiting_me", name: "Waiting on me", color: "#60a5fa" },
    { key: "waiting_reporter", name: "Waiting on reporter", color: "#fbbf24" },
    { key: "inbox", name: "Inbox", color: "#c4b5fd" },
    { key: "closed_recent", name: "Recently closed", color: "#94a3b8" }
  ];
  var ISS_REASONS = {
    "assigned": "Assigned to me",
    "mentioned": "Mentioned me",
    "replied": "Reporter replied",
    "awaiting-reporter": "Awaiting reporter"
  };
  // "Mine" board: PRs I authored across every repo — the developer half.
  var MINE_COLS = [
    { key: "waiting_me", name: "My move", color: "#60a5fa" },
    { key: "waiting_others", name: "Waiting on others", color: "#fbbf24" },
    { key: "merged", name: "Merged", color: "#94a3b8" }
  ];
  var MINE_REASONS = {
    "changes-requested": "Changes requested",
    "ci-failing": "CI failing",
    "conflict": "Conflicts",
    "respond": "Reviewer commented — awaiting your reply",
    "auto-merge-blocked": "Auto-merge blocked (fix checks/branch)",
    "awaiting-first-review": "Awaiting first review",
    "re-review": "Awaiting re-review",
    "approved": "Approved — awaiting merge",
    "merge-queue": "In merge queue",
    "auto-merge": "Auto-merge armed",
    "in-review": "In review"
  };
  var cfg = loadCfg(), pollTimer = null, data = null, busy = false, activeRepo = "";
  var boardMode = "pr"; // "pr" | "issue" | "mine" — which panel the board shows
  var currentCards = {}; // number -> card object (for the click-to-session flow)
  var jumpBusy = false;

  function loadCfg() {
    var c;
    try { c = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || "{}")); }
    catch (e) { c = Object.assign({}, DEFAULTS); }
    // migrate the old single-repo config to the repos array
    if (!Array.isArray(c.repos)) c.repos = [];
    if (c.repo && /^[^/\s]+\/[^/\s]+$/.test(c.repo) && c.repos.indexOf(c.repo) < 0) c.repos.push(c.repo);
    delete c.repo;
    if (!c.sort) c.sort = { waiting_me: "new", waiting_author: "new" };
    if (!c.workspaces || typeof c.workspaces !== "object" || Array.isArray(c.workspaces)) c.workspaces = {};
    // One-time migration from the old global default: seed every configured
    // repo without its own entry, then the default ceases to exist. Repos are
    // meant to each carry an explicit workspace; unset ones open GitHub.
    if (typeof c.workspace === "string" && c.workspace) {
      c.repos.forEach(function (r) { if (!c.workspaces[r]) c.workspaces[r] = c.workspace; });
      wsMigrated = true; // pullCfg must PUSH this, not adopt a stale empty host map over it
    }
    delete c.workspace;
    if (typeof c.autoprompt !== "boolean") c.autoprompt = true;
    if (typeof c.inactiveDays !== "number" || !isFinite(c.inactiveDays) || c.inactiveDays < 0 || c.inactiveDays > 365) c.inactiveDays = 30;
    // Inbox relevance ranking route ("provider/model", "" = account default,
    // "off" = heuristic only) and the free-text topics fed to the model.
    c.relevanceModel = typeof c.relevanceModel === "string" ? c.relevanceModel.slice(0, 120) : "";
    c.relevanceInterests = typeof c.relevanceInterests === "string" ? c.relevanceInterests.slice(0, 500) : "";
    // Inbox triage filters are a per-browser view preference (like `sort`):
    // they never ride the host-synced config, and every field is re-validated
    // so a hand-edited localStorage entry cannot break rendering.
    var ib = c.inbox && typeof c.inbox === "object" ? c.inbox : {};
    c.inbox = {
      drafts: ib.drafts !== false, // default: keep today's behaviour (drafts shown)
      author: typeof ib.author === "string" ? ib.author.slice(0, 80) : "",
      keyword: typeof ib.keyword === "string" ? ib.keyword.slice(0, 120) : "",
      relevance: ib.relevance === true // "sort by relevance" switch, off by default
    };
    // The issue Inbox has its own filters (no draft switch — issues are never
    // drafts) and is validated the same per-browser way.
    var iib = c.issueInbox && typeof c.issueInbox === "object" ? c.issueInbox : {};
    c.issueInbox = {
      author: typeof iib.author === "string" ? iib.author.slice(0, 80) : "",
      keyword: typeof iib.keyword === "string" ? iib.keyword.slice(0, 120) : ""
    };
    // Starred cards ("repo#N" -> 1): a focus helper like `sort`/`inbox`, so it
    // is per-browser and re-validated the same way.
    var st = c.stars && typeof c.stars === "object" && !Array.isArray(c.stars) ? c.stars : {};
    c.stars = {};
    for (var sk in st) {
      var m = /^([^#/\s]+\/[^#/\s]+)#(\d+)$/.exec(String(sk));
      if (m && st[sk]) c.stars[m[1] + "#" + m[2]] = 1;
    }
    return c;
  }
  function saveCfg() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
    cfgDirtyAt = Date.now();
    if (!adopting) pushCfg();
  }

  // ---------- host-synced config ----------
  // Account-wide fields live on the host (~/.dsh/pr-board.config.json) so
  // every device hitting this web UI shares them. The poll interval stays
  // per-browser. saveCfg pushes; pullCfg adopts host changes unless this
  // browser edited something in the last two minutes (anti ping-pong).
  var SYNC_KEYS = ["repos", "user", "workspaces", "autoprompt", "inactiveDays", "relevanceModel", "relevanceInterests"];
  var cfgDirtyAt = 0;
  var adopting = false;
  var wsMigrated = false; // set by loadCfg when the scalar default was just seeded into the map

  function syncedCfg() {
    var out = {};
    SYNC_KEYS.forEach(function (k) { out[k] = cfg[k]; });
    return out;
  }

  function pushCfg() {
    api("/api/pr-board/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(syncedCfg())
    }).catch(function () {});
  }

  function pullCfg(cb) {
    api("/api/pr-board/config").then(function (v) {
      if (!v || !v.ok) return cb && cb();
      // Migration: a device that configured the board before host-sync existed
      // seeds the host file on first contact.
      if (!v.config) {
        if (cfg.repos.length) pushCfg();
        return cb && cb();
      }
      var remote = v.config;
      var same = SYNC_KEYS.every(function (k) { return JSON.stringify(cfg[k]) === JSON.stringify(remote[k]); });
      if (same) return cb && cb();
      // A just-migrated local map outranks a host that never received it:
      // PUSH the seed instead of adopting an empty/stale map over it.
      if (wsMigrated) {
        wsMigrated = false;
        pushCfg();
        return cb && cb();
      }
      if (Date.now() - cfgDirtyAt < 120000) return cb && cb(); // local edit wins, for now
      adopting = true;
      SYNC_KEYS.forEach(function (k) { cfg[k] = remote[k]; });
      if (activeRepo && cfg.repos.indexOf(activeRepo) < 0) activeRepo = cfg.repos[0] || "";
      saveCfg(); // persists locally; adoption must not echo back to the host
      adopting = false;
      restartPolling();
      renderWidget();
      renderBoard();
      refresh(false, true);
      cb && cb();
    }).catch(function () { cb && cb(); });
  }

  // ---------- PR ↔ session bindings ----------
  // Exact, immediate association ("owner/repo#N" -> sessionId). Two layers:
  // localStorage (instant, per-browser) and a HOST-SHARED map (merge-style,
  // read at init/poll, written on every bind) — LLM titles are semantic and
  // cannot be trusted to contain "#N", so the shared map is what makes the
  // first click on a new device resolve exactly.
  var hostBindings = {}; // repo#N -> {sid, t}, refreshed from the host
  var hostBindingsLoaded = false; // false until the first successful GET

  // Re-key any mixed-case entries to lowercase, merging collisions by newest
  // timestamp — legacy local/host data predates the lowercase rule.
  function normalizeBindings(map) {
    var out = {};
    for (var k in map) {
      if (!map[k] || !map[k].sid) continue;
      var lk = String(k).toLowerCase();
      if (!out[lk] || (map[k].t || 0) >= (out[lk].t || 0)) out[lk] = map[k];
    }
    return out;
  }

  function loadBindings() {
    try {
      var b = JSON.parse(localStorage.getItem(BIND_KEY) || "{}");
      var n = normalizeBindings(b && typeof b === "object" ? b : {});
      return n;
    } catch (e) { return {}; }
  }
  function saveBindings(b) { try { localStorage.setItem(BIND_KEY, JSON.stringify(b)); } catch (e) {} }
  function bindSession(key, sid) {
    key = String(key).toLowerCase();
    var b = loadBindings();
    // One session belongs to at most one PR: if this session was previously
    // bound to another PR (blank-session reuse), release the old claim.
    var released = false;
    for (var k in b) if (b[k] && b[k].sid === sid && k !== key) { delete b[k]; released = true; }
    b[key] = { sid: sid, t: Date.now() };
    saveBindings(b);
    hostBindings[key] = { sid: sid, t: Date.now() };
    api("/api/pr-board/bindings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: key, sid: sid, release: true })
    }).catch(function () {});
    return released;
  }
  function boundSession(key) {
    key = String(key).toLowerCase();
    var b = loadBindings();
    var e = b[key];
    // Once the shared map is loaded it is the truth: a DIFFERING host entry
    // (a newer binding from any device — e.g. the other browser re-bound this
    // PR after archiving a duplicate) replaces the local cache instead of
    // each browser forever opening its own stale session.
    if (hostBindingsLoaded) {
      var shared = hostBindings[key];
      if (shared && shared.sid && (!e || e.sid !== shared.sid)) {
        b[key] = shared;
        saveBindings(b);
        e = shared;
      }
    }
    if (!e || !e.sid) {
      // No local entry: fall through to the host-shared map (another device's
      // click), and write a hit through to localStorage so it stays instant.
      var h = hostBindings[key];
      if (h && h.sid) {
        b[key] = { sid: h.sid, t: h.t || Date.now() };
        saveBindings(b);
        e = b[key];
      }
    }
    if (!e || !e.sid) return null;
    // Validate against the live list; a deleted/archived session re-binds.
    var snap = null;
    try { var _ss = svc("sessions"); snap = _ss && _ss.list && _ss.list.getSnapshot(); } catch (x) {}
    // Archived counts as gone: archived sessions stay in the list snapshot
    // (flagged via the workspaces snapshot), and without this check a click
    // would drop you into the archived conversation instead of re-binding.
    var archived = [];
    try {
      var _ws0 = svc("workspaces"); var wsSnap = _ws0 && _ws0.list && _ws0.list.getSnapshot();
      archived = (wsSnap && wsSnap.archivedSessionIds) || [];
    } catch (x) {}
    if ((snap && snap.byId && !(e.sid in snap.byId)) || archived.indexOf(e.sid) >= 0) {
      delete b[key];
      saveBindings(b);
      delete hostBindings[key];
      // Clear the shared map too, or every browser re-hits the stale entry.
      api("/api/pr-board/bindings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: key, sid: "" })
      }).catch(function () {});
      return null;
    }
    return e.sid;
  }

  // Pull the shared map; also uploads any local-only binding exactly once
  // (migrating browsers that clicked before the map was host-shared).
  function pullBindings() {
    api("/api/pr-board/bindings").then(function (v) {
      if (!v || !v.ok || !v.bindings) return;
      hostBindings = normalizeBindings(v.bindings);
      hostBindingsLoaded = true;
      var b = loadBindings();
      var dirty = false;
      for (var k in b) {
        if (!hostBindings[k] && b[k] && b[k].sid) {
          api("/api/pr-board/bindings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ key: k, sid: b[k].sid })
          }).catch(function () {});
          hostBindings[k] = b[k];
          dirty = true;
        }
      }
      if (dirty) saveBindings(b); // no-op write; keeps shape stable
    }).catch(function () {});
  }

  // Developer-side transitions on MY PRs: approved, changes requested, queued
  // or merged. Baseline lives apart from the maintainer one; first load just
  // records the current state (no toast storm).
  var MINE_LAST_KEY = "prboard.minelast";
  function detectMineTransitions(v) {
    var mine = v && v.mine;
    if (!mine || !mine.ok) return;
    var prev = null;
    try { prev = JSON.parse(localStorage.getItem(MINE_LAST_KEY) || "null"); } catch (e) {}
    var prevMap = prev && typeof prev === "object" ? prev : {};
    var next = {};
    var cols = mine.columns || {};
    (cols.waiting_me || []).concat(cols.waiting_others || []).forEach(function (c) {
      next[(c.repo || "") + "#" + c.number] = c.reason || "";
    });
    var mergedNow = {};
    (cols.merged || []).forEach(function (c) { mergedNow[(c.repo || "") + "#" + c.number] = 1; });

    for (var k in next) {
      var was = prevMap[k];
      if (was === undefined) continue; // first baseline
      var now = next[k];
      var m = /^([^#]+)#(\d+)$/.exec(k);
      var where = m ? shortName(m[1]) + " #" + m[2] : k;
      if (now === "changes-requested" && was !== "changes-requested") toast("Your PR " + where + ": changes requested");
      else if (now === "approved" && was !== "approved") toast("Your PR " + where + " got approved 🎉");
      else if (now === "merge-queue" && was !== "merge-queue") toast("Your PR " + where + " entered the merge queue");
    }
    for (var mk in mergedNow) {
      if (prevMap[mk] !== undefined && prevMap[mk] !== "merged") {
        var mm = /^([^#]+)#(\d+)$/.exec(mk);
        toast("Your PR " + (mm ? shortName(mm[1]) + " #" + mm[2] : mk) + " was merged 🎉");
      }
    }
    // merged entries leave the open map; record them so re-merges don't re-toast
    var store = Object.assign({}, next);
    for (var mk2 in mergedNow) store[mk2] = "merged";
    try { localStorage.setItem(MINE_LAST_KEY, JSON.stringify(store)); } catch (e) {}
  }


  function shortName(repo) { return repo.slice(repo.indexOf("/") + 1); }
  function displayName(repo) {
    var n = shortName(repo);
    var clash = cfg.repos.some(function (r) { return r !== repo && shortName(r) === n; });
    return clash ? repo : n;
  }
  function repoData(repo) {
    if (!data || !data.repos) return null;
    for (var i = 0; i < data.repos.length; i++) if (data.repos[i].repo === repo) return data.repos[i];
    return null;
  }
  function currentRepo() { return activeRepo && cfg.repos.indexOf(activeRepo) >= 0 ? activeRepo : (cfg.repos[0] || ""); }

  function api(path, opts, timeoutMs) {
    var controller = timeoutMs && typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer;
    var request = Promise.resolve().then(function () {
      return fetch(path, controller ? Object.assign({}, opts, { signal: controller.signal }) : opts);
    }).then(function (r) {
      if (timeoutMs && r.ok === false) throw new Error("HTTP " + r.status);
      return r.json();
    });
    if (!timeoutMs) return request;
    // Race even when fetch (or response.json) ignores abort: busy must clear.
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        reject(new Error("Refresh timed out after " + timeoutMs / 1000 + "s"));
        if (controller) controller.abort();
      }, timeoutMs);
    });
    return Promise.race([request, timeout]).finally(function () { clearTimeout(timer); });
  }

  function timeAgo(iso) {
    if (!iso) return "";
    var s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 3600) return Math.max(1, Math.floor(s / 60)) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + " h ago";
    return Math.floor(s / 86400) + " d ago";
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ---------- data loading + transition detection ----------
  function keepSnapshot(next, previous, previousTime) {
    if (!next || next.ok || !previous || !previous.ok) return next;
    // Retain card payload, not old lifecycle flags. An active paced cycle is
    // different from a failed update, even when both use the last good cards.
    return Object.assign({}, previous, next, {
      ok: true, stale: true,
      columns: previous.columns, counts: previous.counts,
      issueColumns: previous.issueColumns, issueCounts: previous.issueCounts,
      generatedAt: previous.generatedAt || (!previous.stale ? previousTime : undefined),
      loading: !!next.loading, refreshing: !!next.refreshing,
      warning: next.warning || "", warnings: next.warnings || [],
      progress: next.progress || null,
      error: next.error || (next.loading || next.refreshing ? "" : "Update failed")
    });
  }

  function mergeSnapshots(next, previous) {
    if (!previous || !previous.ok) return next;
    if (!next.ok) {
      var failed = Object.assign({}, next, { ok: false });
      return Object.assign({}, previous, next, {
        ok: true, stale: true, generatedAt: previous.generatedAt,
        loading: !!next.loading, refreshing: !!next.refreshing,
        repos: (previous.repos || []).map(function (rd) { return keepSnapshot(failed, rd, previous.generatedAt); }),
        mine: keepSnapshot(failed, previous.mine, previous.generatedAt)
      });
    }
    var byRepo = {};
    (previous.repos || []).forEach(function (rd) { byRepo[rd.repo] = rd; });
    return Object.assign({}, next, {
      repos: (next.repos || []).map(function (rd) {
        return rd.ok ? Object.assign({}, rd, { generatedAt: rd.generatedAt || next.generatedAt })
          : keepSnapshot(rd, byRepo[rd.repo], previous.generatedAt);
      }),
      mine: next.mine && next.mine.ok
        ? Object.assign({}, next.mine, { generatedAt: next.mine.generatedAt || next.generatedAt })
        : keepSnapshot(next.mine, previous.mine, previous.generatedAt)
    });
  }

  function snapshotStatus(rd) {
    if (!rd) return "";
    var status = rd.refreshing ? "refreshing" : (rd.loading ? "loading first snapshot" : "");
    if (rd.stale) status = "stale · " + (status || "update failed");
    else if (!rd.ok && !status) status = "update failed";
    status += rd.error ? (status ? ": " : "") + rd.error : "";
    var warning = rd.warning || (Array.isArray(rd.warnings) ? rd.warnings.join("; ") : rd.warnings);
    return status + (warning ? (status ? " · " : "") + "partial data: " + warning : "");
  }

  function statusMark(rd) {
    var status = snapshotStatus(rd);
    if (!status) return "";
    var mark = rd.loading && rd.progress && rd.progress.total ? rd.progress.done + "/" + rd.progress.total
      : (rd.refreshing ? "↻" : "⚠");
    return ' <span style="font-size:10px;color:' + (rd.stale || !rd.ok ? "#fbbf24" : "inherit") + '" title="' + esc(status) + '">' + mark + (rd.stale ? " stale" : "") + "</span>";
  }

  function refresh(fresh, quiet) {
    if (!cfg.repos.length) {
      data = { ok: false, error: "No repositories added yet" };
      renderWidget();
      renderBoard();
      return Promise.resolve();
    }
    if (busy) return Promise.resolve();
    busy = true;
    var q = "?repos=" + encodeURIComponent(cfg.repos.join(",")) + "&user=" + encodeURIComponent(cfg.user) +
      "&days=" + (isFinite(cfg.inactiveDays) ? cfg.inactiveDays : 30) + (fresh ? "&fresh=1" : "");
    return api("/api/pr-board/data" + q, null, 30000).then(function (v) {
      data = mergeSnapshots(v, data);
      pruneMergedStars();
      renderWidget();
      renderBoard();
      if (v.ok && !quiet) { detectTransitions(data); detectMineTransitions(data); }
    }).catch(function (e) {
      data = mergeSnapshots({ ok: false, error: e && e.message ? e.message : String(e) }, data);
      renderWidget();
      renderBoard();
    }).finally(function () { busy = false; });
  }

  function detectTransitions(v) {
    var prev = null;
    try { prev = JSON.parse(localStorage.getItem(LAST_KEY) || "null"); } catch (e) {}
    var prevMap = prev && typeof prev === "object" && prev.repos ? prev.repos : {};
    var nextMap = {};
    var anyArrived = false;
    (v.repos || []).forEach(function (rd) {
      if (!rd.ok) return;
      var nowMe = (rd.columns.waiting_me || []).map(function (c) { return c.number; });
      nextMap[rd.repo] = nowMe;
      var old = prevMap[rd.repo];
      if (!old) return;
      var prevSet = {};
      (old || []).forEach(function (n) { prevSet[n] = 1; });
      var arrived = nowMe.filter(function (n) { return !prevSet[n]; });
      arrived.forEach(function (n) {
        var c = rd.columns.waiting_me.filter(function (x) { return x.number === n; })[0];
        anyArrived = true;
        toast("[" + displayName(rd.repo) + "] PR #" + n + (c ? " " + c.title.slice(0, 40) : "") + " is back to you" +
          (c && REASONS[c.reason] ? " (" + REASONS[c.reason] + ")" : ""), c && c.url);
      });
    });
    if (anyArrived) {
      var w = document.getElementById("pr-board-widget");
      if (w) { w.classList.remove("pbw-pulse"); void w.offsetWidth; w.classList.add("pbw-pulse"); }
    }
    try { localStorage.setItem(LAST_KEY, JSON.stringify({ t: Date.now(), repos: nextMap })); } catch (e) {}
  }

  function toast(text, url) {
    var host = document.getElementById("pr-board-toast");
    if (!host) {
      host = document.createElement("div");
      host.id = "pr-board-toast";
      document.body.appendChild(host);
    }
    var t = document.createElement("div");
    t.className = "pbt";
    t.innerHTML = "<b>PR Board</b><br>" + esc(text);
    t.onclick = function () { if (url) window.open(url, "_blank"); t.remove(); };
    host.appendChild(t);
    setTimeout(function () { t.remove(); }, 30000);
  }

  // ---------- click-to-session: find / open / create the review conversation ----------
  // Full key for the binding table; short tag ("repo#N") doubles as the title
  // search needle — after the first message the LLM-generated title contains it.
  // Binding keys are LOWERCASED: repo identifiers arrive in mixed casing
  // across devices ("DeepSpeed" vs "deepspeed"), and case-sensitive keys
  // silently split one PR into two bindings pointing at two sessions.
  function sessionKey(card) { return ((card.repo || currentRepo()) + "#" + card.number).toLowerCase(); }
  function sessionTag(card) { return shortName(card.repo || currentRepo()) + "#" + card.number; }

  // A deployment can mount the session-query index with openAt "never": search
  // then refuses permanently ("session search is disabled"). That is a
  // structural fact about the host, not a failed click — the board must keep
  // working without it.
  function isSessionSearchDisabled(e) {
    return /search is disabled|SESSION_QUERY_SEARCH_DISABLED/i.test(errText(e));
  }

  // Best existing session for a card, read from the browser's session catalog.
  // A title must carry "#N" (bare numbers are too false-positive-prone), and a
  // summary reporting a cwd must live in this repo's workspace. This is the
  // PRIMARY match step: synchronous, free, and independent of the session-query
  // index — which some hosts disable outright. The FTS search further down only
  // adds a second opinion right after page load, while the catalog hydrates.
  function catalogMatch(card, wsPath, tag, byId, candidates) {
    var best = null;
    var needle = new RegExp("#" + card.number + "(?![0-9])");
    var ids = candidates || Object.keys(byId || {});
    for (var k = 0; k < ids.length; k++) {
      var sid = ids[k];
      var summary = byId[sid];
      if (!summary) continue;
      if (wsPath && typeof summary.cwd === "string" && summary.cwd !== wsPath) continue;
      var title = String(summary.title || summary.displayTitle || "").toLowerCase();
      if (!needle.test(title)) continue;
      var score = title.indexOf(tag.toLowerCase()) >= 0 ? 3 : 2;
      var at = typeof summary.updatedAt === "number" ? summary.updatedAt : (Date.parse(summary.updatedAt || "") || 0);
      if (!best || score > best.score || (score === best.score && at > best.at)) best = { score: score, at: at, sid: sid };
    }
    return best;
  }

  // Wire errors carry {code, message?, details?} — message is often absent,
  // so fall through code/details before giving up with a generic string.
  function errText(e) {
    if (e && e.message) return String(e.message);
    if (e && e.code) return e.code + (e.details ? " " + JSON.stringify(e.details).slice(0, 100) : "");
    try { return JSON.stringify(e).slice(0, 140); } catch (x) { return "unknown error"; }
  }

  // Lookup order: binding table (exact, instant) → title search (works once
  // the first message has generated a title, also across browsers) → create.
  // The whole flow is guarded: a synchronous throw anywhere used to kill the
  // click listener and strand jumpBusy=true, which made every later card
  // click a silent no-op — so failures now surface as toasts and the busy
  // flag always clears (watchdog below).
  // Async GitHub fallback: window.open after an await is outside the user
  // gesture chain, so mobile Safari's popup blocker silently eats it. Toast
  // the guidance instead; the visible ↗ button remains the explicit path.
  function ghFallback(reason) {
    toast(reason + " — open GitHub with the ↗ button on the card.");
  }

  // Filesystem path of a workspace id (search-result sessions carry cwd, and
  // workspaces are identified by path there), or null when unknown.
  function workspacePathOf(id) {
    try {
      var _ws1 = svc("workspaces"); var snap = _ws1 && _ws1.list && _ws1.list.getSnapshot();
      var items = (snap && snap.items) || [];
      for (var i = 0; i < items.length; i++) {
        if (items[i].workspaceId === id) return items[i].path || items[i].cwd || null;
      }
    } catch (e) {}
    return null;
  }

  // ---------- workspace picker (click-to-choose, with create) ----------
  // Shown when a card is clicked for a repo with no configured workspace —
  // typical for "mine" PRs in repos outside the monitored list. Picking (or
  // creating) one assigns it, syncs it, and immediately retries the jump.
  function pickWorkspaceFor(card, repo) {
    var opts = workspaceOptions();
    // pickDirectory may live on either face across host generations.
    var dirFace = (function () {
      var faces = [svc("uiWorkspace"), svc("workspaces")];
      for (var i = 0; i < faces.length; i++) {
        if (faces[i] && typeof faces[i].pickDirectory === "function") return faces[i];
      }
      return null;
    })();
    var createFace = (function () {
      var faces = [svc("workspaces"), svc("uiWorkspace")];
      for (var i = 0; i < faces.length; i++) {
        if (faces[i] && typeof faces[i].create === "function") return faces[i];
      }
      return null;
    })();
    var canCreate = !!(dirFace && createFace);
    var backdrop = document.createElement("div");
    backdrop.id = "pr-board-wspick";
    var rows = opts
      .map(function (o) { return '<div class="pbw-wsopt" data-wsid="' + esc(o.id) + '">' + esc(o.label) + "</div>"; })
      .join("");
    backdrop.innerHTML =
      '<div class="pbw-wsbox"><div class="pbw-wstitle">Review workspace for ' + esc(repo) + "</div>" +
      (rows || '<div class="pbw-wsnote">No workspaces yet — create one below.</div>') +
      (canCreate
        ? '<div class="pbw-wsopt pbw-wsnew" data-newws="1">＋ New workspace — choose a directory…</div>'
        : "") +
      '<div class="pbw-wsnote pbw-wscancel" data-wscancel="1">Cancel — open on GitHub instead</div></div>';
    document.body.appendChild(backdrop);
    backdrop.addEventListener("click", function (e) {
      var cancelEl = e.target.closest && e.target.closest("[data-wscancel]");
      if (cancelEl || e.target === backdrop) {
        backdrop.remove();
        if (cancelEl) window.open(card.url, "_blank");
        return;
      }
      var optEl = e.target.closest && e.target.closest("[data-wsid]");
      if (optEl) {
        backdrop.remove();
        assignWorkspace(repo, optEl.getAttribute("data-wsid"), card);
        return;
      }
      var newEl = e.target.closest && e.target.closest("[data-newws]");
      if (newEl) {
        newEl.textContent = "Opening directory picker…";
        dirFace.pickDirectory().then(function (path) {
          if (!path) return;
          return createFace.create({ path: path }).then(function (ws) {
            var id = ws && (ws.workspaceId || ws.id);
            if (!id) throw new Error("create returned no workspace id");
            backdrop.remove();
            assignWorkspace(repo, id, card);
          });
        }).catch(function (err) {
          // pickDirectory throws on cancel too; only surface real failures
          var msg = errText(err);
          if (!/cancel|picker/i.test(msg)) toast("New workspace failed: " + msg);
          newEl.textContent = "＋ New workspace — choose a directory…";
        });
      }
    });
  }

  function assignWorkspace(repo, id, card) {
    cfg.workspaces[repo] = id;
    saveCfg(); // pushes to the host — every device gets it
    openReviewSession(card); // retry the jump with the workspace in place
  }


  function openReviewSession(card) {
    if (jumpBusy) return;
    if (!CTX || !svc("sessions")) {
      console.error("[pr-board] sessions service unavailable:", svcDiag());
      toast("PR board: session service unavailable — reload this page and try again. Use ↗ to open GitHub.");
      return;
    }
    jumpBusy = true;
    setTimeout(function () { if (jumpBusy) { jumpBusy = false; toast("PR board: jump timed out — click again"); } }, 15000);
    try {
      var key = sessionKey(card), tag = sessionTag(card);
      var bound = boundSession(key);
      if (bound) return finishJump(bound, card, false, tag);
      // No workspace for this repo → no session integration at all: an
      // unscoped global search would contradict the per-repo workspace model.
      var repo = card.repo || currentRepo();
      var wsId = workspaceFor(repo);
      if (!wsId) {
        jumpBusy = false;
        pickWorkspaceFor(card, repo);
        return;
      }
      var wsPath = workspacePathOf(wsId);
      var sessionsSvc = svc("sessions");
      // Match order: local catalog (instant, works even where search is
      // disabled) → title search (second opinion while the catalog hydrates) →
      // create. Search by the bare number, not "repo#N": FTS needs every term
      // in the title, and manually-created conversations ("Review PR #8265 …")
      // often don't name the repo.
      var snap = null;
      try { snap = sessionsSvc.list && sessionsSvc.list.getSnapshot(); } catch (e) {}
      var byId = (snap && snap.byId) || {};
      var local = catalogMatch(card, wsPath, tag, byId);
      if (local) {
        bindSession(key, local.sid);
        return finishJump(local.sid, card, false, tag);
      }
      if (typeof sessionsSvc.search !== "function") {
        // No search face at all; the catalog already ruled out a local hit.
        return createReviewSession(card, key, tag);
      }
      var searchController = new AbortController();
      var searchTimer = setTimeout(function () { searchController.abort(); }, 15000);
      Promise.resolve(sessionsSvc.search(String(card.number), searchController.signal)).then(function (res) {
        if (res && res.ok) {
          // Current hosts return only {sessionId, snippet}; titles and cwd live
          // in the catalog. Legacy rich results carry them inline — resolve
          // each hit through whichever source has it, then score them alike.
          var items = (res.value && res.value.items) || [];
          var ids = [], lookup = {};
          for (var i = 0; i < items.length; i++) {
            var sid = items[i].sessionId || items[i].id;
            if (!sid) continue;
            ids.push(sid);
            lookup[sid] = byId[sid] || items[i];
          }
          var best = catalogMatch(card, wsPath, tag, lookup, ids);
          if (best) {
            bindSession(key, best.sid);
            return finishJump(best.sid, card, false, tag);
          }
          return createReviewSession(card, key, tag);
        }
        // A disabled index can never answer, so it means "no match": create a
        // session instead of punting the click to GitHub.
        if (isSessionSearchDisabled(res && res.error)) return createReviewSession(card, key, tag);
        throw (res && res.error) || new Error("Session search failed");
      }).catch(function (e) {
        jumpBusy = false;
        ghFallback("Session search/jump failed: " + errText(e));
      }).finally(function () { clearTimeout(searchTimer); });
    } catch (e) {
      jumpBusy = false;
      console.error("[pr-board] openReviewSession failed:", e);
      toast("PR board: click failed — " + errText(e) + " (details in console)");
    }
  }

  // Where this repo's review sessions open: an explicit per-repo workspace,
  // or nowhere (cards open GitHub). There is deliberately no global default.
  function workspaceFor(repo) {
    var m = cfg.workspaces || {};
    if (m[repo]) return m[repo];
    // GitHub is case-insensitive but config keys are not: a repo entered as
    // "deepspeed" on one device and "DeepSpeed" on another must still resolve.
    var lower = String(repo).toLowerCase();
    for (var k in m) if (Object.prototype.hasOwnProperty.call(m, k) && k.toLowerCase() === lower) return m[k];
    return "";
  }

  function createReviewSession(card, key, tag) {
    var repo = card.repo || currentRepo();
    var wsId = workspaceFor(repo);
    if (!wsId) {
      jumpBusy = false;
      ghFallback("No review workspace configured for " + repo + ". Set one in Settings");
      return;
    }
    var _wsSvc = svc("workspaces");
    // The split runtime moved the New Session flow off the workspaces CRUD
    // face onto a separate uiWorkspace service (connectWorkspace returns the
    // sessionId; startSession stays fire-and-forget). Prefer connect, then
    // either face's startSession, then report.
    var _uiWs = svc("uiWorkspace");
    var _connectFn = _uiWs && typeof _uiWs.connectWorkspace === "function" ? function (id) { return _uiWs.connectWorkspace(id); } : null;
    var _startFn = null;
    if (_uiWs && typeof _uiWs.startSession === "function") _startFn = function (id) { _uiWs.startSession(id); };
    else if (_wsSvc && typeof _wsSvc.startSession === "function") _startFn = function (id) { _wsSvc.startSession(id); };
    if (!_connectFn && !_startFn) {
      jumpBusy = false;
      var diag = svcDiag();
      console.error("[pr-board] workspaces service unavailable — diagnostics:", JSON.stringify(diag));
      ghFallback("Creating review session failed: no session-start API on this host "
        + "[get:" + diag.get + " wsProp:" + diag.wsProp + " uiWs:" + diag.uiWs + " ss:" + diag.ss
        + " keys:" + diag.keys.slice(0, 60) + "] — full details in the browser console");
      return;
    }
    if (_connectFn) {
      // Deterministic path: the id comes back directly.
      _connectFn(wsId).then(function (sid) {
        if (!sid) throw new Error("connectWorkspace returned no session id");
        bindSession(key, sid);
        finishJump(sid, card, true, tag);
        if (cfg.autoprompt !== false) sendReviewPrompt(sid, card, tag, 8);
      }, function (e) {
        jumpBusy = false;
        ghFallback("Creating review session failed: " + errText(e));
      });
      return;
    }
    // Legacy fire-and-forget path: startSession opens the session itself, so
    // watch the sessions list until `current` moves to a NEW blank session.
    var before = null;
    try { before = (svc("sessions").list.getSnapshot() || {}).current; } catch (e) {}
    try { _startFn(wsId); }
    catch (e) {
      jumpBusy = false;
      ghFallback("Creating review session failed: " + errText(e));
      return;
    }
    // startSession is fire-and-forget: watch the sessions list until `current`
    // moves to a NEW blank session, then bind it and hand the agent its PR.
    var done = false, tries = 0, unsub = null;
    var stop = function () { if (unsub) { try { unsub(); } catch (e) {} unsub = null; } };
    var check = function () {
      if (done) return;
      var snap = null;
      try { snap = svc("sessions").list.getSnapshot(); } catch (e) { return; }
      var cur = snap && snap.current;
      if (!cur || cur === before) return;
      var summary = snap.byId && snap.byId[cur];
      if (!summary || !summary.blank) return;
      done = true;
      stop();
      bindSession(key, cur);
      finishJump(cur, card, true, tag);
      if (cfg.autoprompt !== false) {
        sendReviewPrompt(cur, card, tag, 8);
      } else {
        toast("Session is blank and untitled until you send something — next click reuses it via the binding table");
      }
    };
    try { unsub = svc("sessions").list.subscribe(check); } catch (e) {}
    var timer = setInterval(function () {
      if (done || ++tries > 40) {
        clearInterval(timer);
        stop();
        if (!done) { jumpBusy = false; toast("Session opened but could not be identified for binding"); }
        return;
      }
      check();
    }, 250);
  }

  // Send the first review prompt into the fresh session. This is what makes
  // the whole flow work: the LLM title is generated from the first message
  // (blank sessions cannot hold titles), and the agent receives its PR context
  // without being told to go look for one. binding() may not be materialized
  // the instant `current` moves, and prompt() resolves with {ok:false,...}
  // rather than throwing — retry both, toast the wire cause on terminal failure.
  function sendReviewPrompt(sid, card, tag, attempts) {
    var b = null;
    try { var _sb = svc("sessions"); b = _sb && _sb.binding && _sb.binding(sid); } catch (e) {}
    var sess = b && b.session;
    if (!sess || typeof sess.prompt !== "function") {
      if (attempts > 0) return setTimeout(function () { sendReviewPrompt(sid, card, tag, attempts - 1); }, 500);
      toast("Review prompt not sent: session object unavailable — paste the PR link yourself");
      return;
    }
    var repo = card.repo || currentRepo();
    // Context + memory restore, not a workflow: the first message tells the
    // agent WHICH item this session is about (PR or issue), hands it the
    // board's own snapshot as a starting point, and asks it to summarize what
    // has recently HAPPENED (events and standing, never a code walkthrough)
    // before asking what to do. It also seeds the LLM session title, keeping
    // title search by "repo#N" working.
    var isIssue = card.kind === "issue";
    var facts = [];
    var stateNames = isIssue
      ? { waiting_me: "waiting on me", waiting_reporter: "waiting on reporter", inbox: "untriaged" }
      : { waiting_me: "waiting on me", waiting_author: "waiting on author", ready_merge: "ready to merge", inbox: "untriaged" };
    var reasonMap = isIssue ? ISS_REASONS : REASONS;
    var fact = (stateNames[card.state] || card.state) + (reasonMap[card.reason] ? " — " + reasonMap[card.reason] : "");
    facts.push(fact);
    if (!isIssue) {
      if (card.ci === "FAILURE" || card.ci === "ERROR") facts.push("CI failing");
      else if (card.ci === "PENDING") facts.push("CI running");
      else if (card.ci === "SUCCESS") facts.push("CI green");
      if (card.mergeable === "CONFLICTING") facts.push("has conflicts");
      if (card.isDraft) facts.push("draft");
    }
    var kindWord = isIssue ? "issue" : "pull request";
    var text =
      "This session is for working on " + kindWord + " " + repo + "#" + card.number +
      (card.title ? ' — "' + String(card.title).slice(0, 80) + '"' : "") +
      (card.author ? " by @" + card.author : "") + ".\n" +
      "URL: " + card.url + "\n" +
      "My board currently says: " + facts.join("; ") + ".\n\n" +
      (isIssue
        ? "First, refresh that into an accurate picture: use gh (e.g. `gh issue view " + card.number + " --repo " + repo + "` " +
          "and the issue comments / timeline via `gh api`) to pull what has recently happened, " +
          "then give me a brief summary of the EVENTS and current standing — who commented what and when, labels, open/closed state. " +
          "Do NOT explain the code; this is context restoration.\n"
        : "First, refresh that into an accurate picture: use gh (e.g. `gh pr view " + card.number + " --repo " + repo + " --json state,reviewDecision,statusCheckRollup` " +
          "and the PR timeline / recent reviews and comments via `gh api`) to pull what has recently happened, " +
          "then give me a brief summary of the EVENTS and current standing — who reviewed/commented/pushed what and when, CI and merge status. " +
          "Do NOT explain or walk through the code; this is context restoration, not review.\n") +
      "After the summary, ask me what I'd like to do next and follow my direction. " +
      "Never post anything to GitHub without my explicit approval.";
    try {
      var r = sess.prompt([{ type: "text", text: text }], "queue");
      if (r && typeof r.then === "function") r.then(function (res) {
        if (res && res.ok) return; // silent on success — the session itself is the feedback
        if (attempts > 0) setTimeout(function () { sendReviewPrompt(sid, card, tag, attempts - 1); }, 500);
        else toast("Review prompt rejected: " + errText(res && res.error) + " — paste the PR link yourself");
      }, function (e) {
        if (attempts > 0) setTimeout(function () { sendReviewPrompt(sid, card, tag, attempts - 1); }, 500);
        else toast("Review prompt error: " + errText(e));
      });
    } catch (e) {
      if (attempts > 0) setTimeout(function () { sendReviewPrompt(sid, card, tag, attempts - 1); }, 500);
      else toast("Review prompt error: " + errText(e));
    }
  }

  // Reveal the session in the main panel. 0.1.7-rc hosts dropped
  // sessions.open(id) for a retention model: binding(id) (and thus the
  // session.prompt() the autoprompt needs) only answers once a scope is
  // retained — which uiWorkspace.openSession → replaceMain → retain does
  // synchronously, while also navigating. Keep sessions.open for older hosts.
  function revealSession(sessionId) {
    var ui = svc("uiWorkspace");
    if (ui && typeof ui.openSession === "function") {
      try { ui.openSession(sessionId); return; } catch (e) { console.error("[pr-board] openSession failed:", e); }
    }
    var sessions = svc("sessions");
    if (sessions && typeof sessions.open === "function") {
      sessions.open(sessionId);
      return;
    }
    throw new Error("Could not open session: uiWorkspace.openSession is unavailable or failed (reload this page; details in console)");
  }

  function finishJump(sessionId, card, created, tag) {
    revealSession(sessionId);
    jumpBusy = false;
    var ov = document.getElementById("pr-board-overlay");
    if (ov) ov.classList.remove("pb-show");
  }

  // ---------- sidebar widget ----------
  // Locate the sidebar root: ui-sidebar defines --dsh-sidebar-inline-padding on it.
  // Walk up from the New-chat button first, then fall back to a full-page CSS-variable scan.
  function findSidebar() {
    var btns = document.querySelectorAll("button"), i, p, cs, d;
    for (i = 0; i < btns.length; i++) {
      if (!/(new|新建)/i.test(btns[i].textContent || "")) continue; // "新建" = New in Chinese UIs
      p = btns[i].parentElement;
      for (d = 0; p && d < 6; d++) {
        try { cs = getComputedStyle(p); } catch (e) { break; }
        if (cs.getPropertyValue("--dsh-sidebar-inline-padding")) return p;
        p = p.parentElement;
      }
    }
    var els = document.querySelectorAll("body *");
    for (i = 0; i < els.length; i++) {
      try { cs = getComputedStyle(els[i]); } catch (e) { continue; }
      if (cs.getPropertyValue("--dsh-sidebar-inline-padding")) return els[i];
    }
    return null;
  }

  function widgetHtml() {
    return '<div class="pbw-head"><span>PR Board</span><button class="pbw-add" id="pbw-add" title="Add a repository">+</button></div>' +
      '<div class="pbw-list" id="pbw-row"><span class="pbw-chip" style="opacity:.6">Loading…</span></div>' +
      // Collapsed-rail face: hidden by default, shown by CSS when .pbw-rail is set.
      // git-pull-request glyph, so it reads as this plugin next to the host's icons.
      // No title= here: the hover panel is the tooltip, and a native one would
      // pop over it. aria-label keeps the button readable to assistive tech.
      '<div class="pbw-railbtn" id="pbw-railbtn" aria-label="PR Board">' +
      '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
      '<path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"/></svg>' +
      '<span class="pbw-railbadge" id="pbw-railbadge" hidden></span></div>';
  }

  // Shared widget click handling: + adds a repo, the PR row opens the PR
  // board for that repo, the indented issue row opens its issue board.
  function widgetClick(e) {
    var addEl = e.target.closest && e.target.closest("#pbw-add");
    if (addEl) { e.stopPropagation(); addRepo(); return; }
    var issEl = e.target.closest && e.target.closest("[data-widget-issues]");
    if (issEl) { openBoard(issEl.getAttribute("data-widget-issues"), "issue"); return; }
    var mineEl = e.target.closest && e.target.closest("[data-widget-mine]");
    if (mineEl) { openBoard("", "mine"); return; }
    var repoEl = e.target.closest && e.target.closest("[data-widget-repo]");
    if (repoEl) { openBoard(repoEl.getAttribute("data-widget-repo"), "pr"); return; }
    openBoard();
  }

  // Mount the widget into the sidebar (move + clear pill inline styles if it exists)
  function mountInSidebar(sidebar) {
    var w = document.getElementById("pr-board-widget");
    if (!w) {
      w = document.createElement("div");
      w.id = "pr-board-widget";
      w.innerHTML = widgetHtml();
      w.addEventListener("click", widgetClick);
    } else {
      w.style.cssText = "";
    }
    sidebar.insertBefore(w, sidebar.lastChild);
    watchCollapse(sidebar, w);
    return w;
  }

  // Collapsed sidebar = icon rail. The host marks it with a hashed class
  // (`hHd-Xa_collapsed`) whose prefix changes per build, so width is the
  // stable signal: the rail sits near 56px, any expanded sidebar is far
  // wider. Re-evaluated on the sidebar's own attribute/resize changes.
  var RAIL_MAX_WIDTH = 120;
  function syncRail(sidebar, w) {
    var rail = sidebar.getBoundingClientRect().width <= RAIL_MAX_WIDTH;
    w.classList.toggle("pbw-rail", rail);
    // Leaving rail mode with the panel still open would strand a fixed-position
    // list over the expanded sidebar.
    if (!rail) w.classList.remove("pbw-hover");
    if (rail) renderRailBadge();
  }

  // Hover panel on the rail: show the same .pbw-list the expanded widget
  // renders. Placed beside the button in viewport coordinates and clamped to
  // stay on screen; a short close delay lets the pointer cross the gap from
  // the button to the panel without it vanishing.
  var railHideTimer = null;
  function placeRailPanel(w) {
    var btn = w.querySelector(".pbw-railbtn");
    var list = w.querySelector(".pbw-list");
    if (!btn || !list) return;
    var r = btn.getBoundingClientRect();
    list.style.left = Math.round(r.right + 8) + "px";
    list.style.top = "0px"; // reset before measuring, so a stale top cannot skew the height
    var h = list.getBoundingClientRect().height;
    var top = Math.round(r.top + r.height / 2 - h / 2);
    var max = window.innerHeight - h - 8;
    list.style.top = Math.max(8, Math.min(top, Math.max(8, max))) + "px";
  }

  function bindRailHover(w) {
    if (w.__pbwHoverBound) return;
    w.__pbwHoverBound = true;
    var open = function () {
      if (!w.classList.contains("pbw-rail")) return;
      if (railHideTimer) { clearTimeout(railHideTimer); railHideTimer = null; }
      w.classList.add("pbw-hover");
      placeRailPanel(w);
    };
    var close = function () {
      if (railHideTimer) clearTimeout(railHideTimer);
      railHideTimer = setTimeout(function () { w.classList.remove("pbw-hover"); }, 180);
    };
    w.addEventListener("mouseenter", open);
    w.addEventListener("mouseleave", close);
    // The panel is a child of the widget, so its own enter/leave already ride
    // the widget's handlers; keep focus parity for keyboard users.
    w.addEventListener("focusin", open);
    w.addEventListener("focusout", close);
  }

  function watchCollapse(sidebar, w) {
    if (w.__pbwWatched) return;
    w.__pbwWatched = true;
    bindRailHover(w);
    var apply = function () { syncRail(sidebar, w); };
    apply();
    // Class flips drive the collapse; the width transition settles a frame later.
    new MutationObserver(function () {
      apply();
      setTimeout(apply, 220);
    }).observe(sidebar, { attributes: true, attributeFilter: ["class", "style"] });
    if (typeof ResizeObserver === "function") new ResizeObserver(apply).observe(sidebar);
  }

  // Total items awaiting MY move — the one number worth surfacing on the rail
  // badge. Matches the "me" columns of the expanded widget: per-repo PRs and
  // issues waiting on me, plus my own PRs that need my move.
  function myTotal() {
    var n = 0;
    if (!data || !data.ok) return 0;
    cfg.repos.forEach(function (repo) {
      var rd = repoData(repo);
      if (!rd || !rd.ok) return;
      n += (rd.counts && rd.counts.waiting_me) || 0;
      n += (rd.issueCounts && rd.issueCounts.waiting_me) || 0;
    });
    if (data.mine && data.mine.ok) n += (data.mine.counts && data.mine.counts.waiting_me) || 0;
    return n;
  }

  function renderRailBadge() {
    var b = document.getElementById("pbw-railbadge");
    if (!b) return;
    var n = myTotal();
    b.textContent = n > 99 ? "99+" : String(n);
    b.hidden = n === 0;
    var label = n === 0 ? "PR Board" : "PR Board — " + n + " awaiting your move";
    var btn = document.getElementById("pbw-railbtn");
    // aria-label, not title: the hover panel already says this, and a native
    // tooltip would pop over it.
    if (btn) btn.setAttribute("aria-label", label);
    // The panel carries the same line as its heading, via ::before.
    var row = document.getElementById("pbw-row");
    if (row) row.setAttribute("data-pbw-title", label);
    // A refresh that lands while the hover panel is open changes its height;
    // re-anchor it so it stays centred on the button and on screen.
    var w = document.getElementById("pr-board-widget");
    if (w && w.classList.contains("pbw-hover")) placeRailPanel(w);
  }

  function renderWidget() {
    renderRailBadge();
    var row = document.getElementById("pbw-row");
    if (!row) return;
    if (!cfg.repos.length) {
      row.innerHTML = '<span class="pbw-chip" style="opacity:.6">No repositories · + to add one</span>';
      return;
    }
    if (!data || !data.ok) {
      row.innerHTML = '<span class="pbw-chip" style="opacity:.6">' + esc((data && data.error) || "Loading…") + "</span>";
      return;
    }
    var html = "";
    cfg.repos.forEach(function (repo) {
      var rd = repoData(repo);
      if (!rd || !rd.ok) {
        // First-snapshot loading shows live search progress, not a scary error.
        var lp = rd && rd.loading && rd.progress && rd.progress.total ? rd.progress.done + "/" + rd.progress.total : "…";
        html += '<div class="pbw-repo" data-widget-repo="' + esc(repo) + '" title="' + esc(repo) + '"><span class="pbw-name">' +
          esc(displayName(repo)) + '</span><span class="pbw-chip" style="opacity:.6" title="' + esc(snapshotStatus(rd)) + '">' + (rd && !rd.loading && !rd.refreshing ? "⚠ update failed" : "⏳ " + lp) + "</span></div>";
        return;
      }
      var c = rd.counts;
      var ic = rd.issueCounts || { waiting_me: 0, waiting_reporter: 0, inbox: 0 };
      // Two aligned rows in one grid: name | kind label (right-aligned against
      // the numbers) | four number columns. Issue numbers share the PR columns,
      // so me/reporter sit directly under their PR counterparts and the inbox
      // count sits under the PR inbox; there is no issue "ready" concept.
      html += '<div class="pbw-rblock" data-widget-repo="' + esc(repo) + '" title="' + esc(repo) + ' pull requests">' +
        '<span class="pbw-name">' + esc(displayName(repo)) + statusMark(rd) + "</span>" +
        '<span class="pbw-kind" title="pull requests">pr</span>' +
        '<span class="pbw-cell me" title="PRs waiting on me">' + c.waiting_me + "</span>" +
        '<span class="pbw-cell author" title="PRs waiting on author">' + c.waiting_author + "</span>" +
        '<span class="pbw-cell ready" title="PRs ready to merge">' + c.ready_merge + "</span>" +
        '<span class="pbw-cell inbox" title="New PRs to triage">' + c.inbox + "</span>" +
        '<span class="pbw-kind pbw-kind-iss" data-widget-issues="' + esc(repo) + '" title="' + esc(repo) + ' issues">issue</span>' +
        '<span class="pbw-cell me pbw-ic1" data-widget-issues="' + esc(repo) + '" title="Issues waiting on me">' + ic.waiting_me + "</span>" +
        '<span class="pbw-cell author pbw-ic2" data-widget-issues="' + esc(repo) + '" title="Issues waiting on reporter">' + ic.waiting_reporter + "</span>" +
        '<span class="pbw-cell inbox pbw-ic3" data-widget-issues="' + esc(repo) + '" title="New issues to triage">' + (typeof ic.inbox === "number" ? ic.inbox : 0) + "</span>" +
        "</div>";
    });
    // Global "mine" row: PRs I authored in every repo — my move / their move.
    // While the first mine cycle drains, show its search progress instead of
    // misleading zeros (the row only counts after a good load).
    var mn = data && data.mine && data.mine.ok ? data.mine.counts : null;
    if (mn) {
      html += '<div class="pbw-rblock pbw-mine-row" data-widget-mine="1" title="Pull requests you authored (all repos)">' +
        '<span class="pbw-name">mine' + statusMark(data.mine) + '</span><span class="pbw-kind">pr</span>' +
        '<span class="pbw-cell me" title="My PRs needing my move">' + mn.waiting_me + "</span>" +
        '<span class="pbw-cell author" title="My PRs waiting on others">' + mn.waiting_others + "</span>" +
        "</div>";
    } else {
      var mp = data && data.mine && data.mine.loading && data.mine.progress && data.mine.progress.total
        ? data.mine.progress.done + "/" + data.mine.progress.total : "…";
      html += '<div class="pbw-rblock pbw-mine-row" data-widget-mine="1" title="Pull requests you authored (all repos)">' +
        '<span class="pbw-name">mine' + statusMark(data.mine) + '</span><span class="pbw-kind">pr</span>' +
        '<span class="pbw-cell me" style="opacity:.6" title="loading first snapshot">⏳</span>' +
        '<span class="pbw-cell author" style="opacity:.6" title="loading first snapshot">' + mp + "</span>" +
        "</div>";
    }
    row.innerHTML = html;
  }

  // ---------- board ----------
  // ---------- PR size stats (scheme A: GitHub diffstat) ----------
  // Compact figures: >=1000 renders as 1.2k to keep the meta row one line.
  function pbNum(n) {
    return n >= 10000 ? Math.round(n / 1000) + "k" : n >= 1000 ? (Math.round(n / 100) / 10).toFixed(1).replace(/\.0$/, "") + "k" : String(n);
  }
  // GraphQL cards carry files/additions/deletions; search-API cards (inbox,
  // merged) leave them null and render nothing rather than a fake zero.
  function sizeHtml(c) {
    if (c.files == null && c.additions == null) return "";
    return '<span class="pbo-size" title="' + (c.files == null ? "?" : c.files) + ' files changed, +' +
      (c.additions || 0) + " -" + (c.deletions || 0) + '">' +
      (c.files != null ? '<span class="pb-files">' + pbNum(c.files) + " files</span>" : "") +
      '<span class="pb-add">+' + pbNum(c.additions || 0) + "</span>" +
      '<span class="pb-del">-' + pbNum(c.deletions || 0) + "</span></span>";
  }

  function formatDuration(ms) {
    if (!(ms > 0) || !isFinite(ms)) return "";
    var mins = Math.max(1, Math.round(ms / 60000));
    if (mins < 60) return mins + "m";
    var hrs = Math.round(mins / 60);
    if (hrs < 48) return hrs + "h";
    return Math.round(hrs / 24) + "d";
  }

  // Author responsiveness tint + tooltip on involved columns only (never Inbox,
  // Merged, Recently closed, or Mine). Powered by the host's cached 30-day
  // GitHub contribution calendar, Busy status, and this PR/issue's own rounds.
  function authorHtml(c, colKey) {
    var handle = "@" + esc(c.author);
    var a = c.authorActivity;
    if (!a || !c.author || boardMode === "mine" || colKey === "inbox" || colKey === "merged" || colKey === "closed_recent") {
      return "<span>" + handle + "</span>";
    }
    var tier = a.tier === "fast" || a.tier === "moderate" || a.tier === "busy" ? a.tier : "slow";
    var lines = [];
    if (tier === "busy") {
      var msg = a.status && a.status.message ? ": " + a.status.message : "";
      var until = a.status && a.status.expiresAt ? " (until " + String(a.status.expiresAt).slice(0, 10) + ")" : "";
      lines.push("Busy / limited availability" + msg + until);
    } else if (tier === "fast") {
      lines.push("Likely fast reply (~hours\u20131d)");
    } else if (tier === "moderate") {
      lines.push("Likely reply in a few days");
    } else {
      lines.push("May reply slowly (low recent public GitHub activity)");
    }
    if (a.total30 > 0 || a.daysSinceActive != null) {
      var recency = a.daysSinceActive === 0 ? "today"
        : (a.daysSinceActive === 1 ? "yesterday"
          : (a.daysSinceActive != null ? a.daysSinceActive + "d ago" : "recently"));
      lines.push("GitHub: active " + recency + " \u00b7 " + (a.activeDays30 || 0) + "/30d (" + (a.total30 || 0) + " contributions)");
    } else {
      lines.push("GitHub: no public contributions in 30d (may work in private repos)");
    }
    if (a.status && a.status.message && tier !== "busy") {
      lines.push("Status: " + a.status.message);
    }
    var itemParts = [];
    if (a.replyMs != null && a.replyRounds > 0) {
      itemParts.push("typical reply ~" + formatDuration(a.replyMs) + " (" + a.replyRounds + (a.replyRounds === 1 ? " round" : " rounds") + ")");
    }
    if (a.itemLastTs > 0) {
      itemParts.push("author last touched " + timeAgo(new Date(a.itemLastTs).toISOString()));
    }
    if (itemParts.length) {
      lines.push((c.kind === "issue" ? "This issue: " : "This PR: ") + itemParts.join(" \u00b7 "));
    }
    var busyTag = tier === "busy" ? '<em class="pbo-act-busy-tag">busy</em>' : "";
    return '<span class="pbo-author pbo-act-' + tier + '" title="' + esc(lines.join("\n")) + '">' +
      handle + busyTag + "</span>";
  }

  function cardHtml(c, colKey) {
    var reasons = c.kind === "issue" ? ISS_REASONS : (boardMode === "mine" ? MINE_REASONS : REASONS);
    var meta = '<div class="pbo-meta">' +
      (boardMode === "mine" && c.repo ? "<span>" + esc(shortName(c.repo)) + "</span>" : "") +
      authorHtml(c, colKey) +
      (colKey === "inbox" ? relevanceHtml(c) : "") +
      priorityHtml(c, colKey) +
      (c.when ? "<span>" + esc(timeAgo(c.when)) + "</span>" : "");
    if (colKey !== "merged" && colKey !== "closed_recent" && c.reason && reasons[c.reason]) meta += '<span class="pbo-reason">' + esc(reasons[c.reason]) + '</span>';
    if (c.kind !== "issue") {
      if (c.ci === "FAILURE" || c.ci === "ERROR") meta += '<span class="pbo-badge-cifail">CI failing</span>';
      else if (c.ci === "PENDING") meta += '<span class="pbo-badge-cirun">CI running</span>';
      else if (c.ci === "EXPECTED") meta += '<span class="pbo-badge-ciqueue">CI queued</span>';
      else if (c.ci === "SUCCESS") meta += '<span class="pbo-badge-cipass">CI ✓</span>';
      if (c.mergeable === "CONFLICTING") meta += '<span class="pbo-badge-conflict">conflict</span>';
      if (c.isDraft) meta += '<span class="pbo-badge-draft">draft</span>';
      if (c.partial) meta += '<span class="pbo-badge-partial" title="GitHub could not serialize one or more review nodes; this card is classified from the readable timeline">review data partial</span>';
      meta += sizeHtml(c);
    }
    meta += "</div>";
    // "I'll review" only makes sense for PRs: it requests a GitHub review.
    // Issue Inbox cards have no reviewer slot, so they get no claim button.
    var claim = colKey === "inbox" && c.kind !== "issue"
      ? '<button class="pbo-claim" data-claim="' + c.number + '">I&#39;ll review</button>' : "";
    // Two click zones: the #number anchor goes to GitHub (middle-click and
    // copy-link work natively), the rest of the card jumps into the session.
    // The ★ button is a third zone: it toggles the star (stopPropagation in
    // the board click handler) without triggering a session jump.
    var starred = isStarred(c);
    return '<div class="pbo-card' + (starred ? " pb-starred" : "") + '" data-num="' + c.number + '" data-repo="' + esc(c.repo || "") + '" data-url="' + esc(c.url) + '">' +
      '<button class="pbo-star' + (starred ? " pb-on" : "") + '" data-star="' + esc(starKey(c)) + '" title="' + (starred ? "Unstar" : "Star") + ' — mark this PR to find it fast" aria-pressed="' + (starred ? "true" : "false") + '">&#9733;</button>' +
      '<button class="pbo-gh" data-gh="' + esc(c.url) + '" title="Open on GitHub">↗</button>' +
      '<div class="pbo-title-line"><a class="pbo-num" data-gh="' + esc(c.url) + '" href="' + esc(c.url) + '" target="_blank" rel="noopener" title="Open #' + c.number + ' on GitHub">#' + c.number + "</a>" + esc(c.title) + "</div>" + meta + claim + "</div>";
  }

  // A repo whose first paced cycle is still draining renders as a progress
  // box, not an error: spinner + "n/m searches" straight from the host-side
  // search-lane counters, plus a paced-queue ETA hint.
  function loadingHtml(label, rd) {
    if (rd && !rd.loading && !rd.refreshing) return '<div class="pbo-error" role="alert">' + esc(label) + ": " + esc(snapshotStatus(rd)) + "</div>";
    var p = rd && rd.progress;
    var prog = p && p.total ? " · " + p.done + "/" + p.total + " searches" : "";
    var eta = p && p.total ? " · ~" + Math.max(1, Math.round((p.total - p.done) * 4)) + "s left" : "";
    return '<div class="pbo-loading">⏳ ' + esc(label) + ": loading first snapshot" + prog + eta +
      '<div style="font-size:11px;opacity:.6;margin-top:4px">' + esc(rd && rd.error ? rd.error : "") + "</div></div>";
  }

  // ---------- inbox triage filters ----------
  // Two substring fields (author login, title keyword or number) sit at the
  // right end of the Inbox header row, after "Inbox <n>"; the PR board adds a
  // draft switch. They narrow the cards the host already delivered for this
  // column — no extra `gh` search, so the candidate pool stays what the host
  // fetched (its newest 100 open PRs / issues). The two boards keep separate
  // filter state (cfg.inbox / cfg.issueInbox) because the interesting authors
  // and keywords differ. The header count turns into "shown/total" as soon as
  // anything is hidden, so a zero is never mistaken for "no items". The fields
  // are sized to the header's own height, so putting them inline costs no
  // vertical space and keeps every column aligned.
  var inboxRaw = []; // unfiltered PR inbox list from the last renderBoard() pass
  var issueInboxRaw = []; // unfiltered issue inbox list from the last renderBoard() pass
  var inboxSaveTimer = null;

  function inboxFilters() {
    if (boardMode === "issue") {
      if (!cfg.issueInbox || typeof cfg.issueInbox !== "object") cfg.issueInbox = { author: "", keyword: "" };
      return cfg.issueInbox;
    }
    return cfg.inbox || {};
  }

  function inboxVisible(list) {
    var f = inboxFilters();
    // Issues are never drafts, so the switch only exists on the PR board.
    var drafts = boardMode !== "issue" && f.drafts !== false;
    var author = String(f.author || "").trim().replace(/^@+/, "").toLowerCase();
    var kw = String(f.keyword || "").trim().toLowerCase();
    if (drafts && !author && !kw) return list;
    return list.filter(function (c) {
      if (!drafts && c.isDraft) return false;
      if (author && String(c.author || "").toLowerCase().indexOf(author) < 0) return false;
      if (kw) {
        var hit = String(c.title || "").toLowerCase().indexOf(kw) >= 0 ||
          (/^\d+$/.test(kw) && String(c.number).indexOf(kw) >= 0);
        if (!hit) return false;
      }
      return true;
    });
  }

  function countHtml(shown, total) {
    return shown === total ? String(total) : shown + '<span class="pbo-count-of">/' + total + "</span>";
  }

  // Inbox order: newest-first unless the "relevance" switch is on (PR board
  // only — issue cards carry no score). Score desc, then newest first; cards
  // with no signal (no `relevance`) sort as 0 and stay newest-first among
  // themselves, so an unscored Inbox is simply today's order.
  function relevanceOn() {
    return boardMode !== "issue" && !!(cfg.inbox && cfg.inbox.relevance);
  }
  function relevanceScore(c) {
    return c && c.relevance && isFinite(c.relevance.score) ? c.relevance.score : 0;
  }
  function inboxOrdered(list) {
    if (!relevanceOn()) return list;
    return list.slice().sort(function (a, b) {
      var d = relevanceScore(b) - relevanceScore(a);
      return d !== 0 ? d : (b.whenTs || 0) - (a.whenTs || 0);
    });
  }
  function relevanceHtml(c) {
    var r = c.relevance;
    if (!r || !relevanceOn()) return "";
    var pct = Math.round(relevanceScore(c) * 100);
    var tier = pct >= 75 ? "hi" : (pct >= 45 ? "mid" : "lo");
    var why = r.why ? r.why : "no specific signal";
    var lines = ["Relevance " + pct + "/100 — " + why];
    if (r.source === "llm") {
      lines.push("Model " + (r.model || "ranking") + " " + Math.round((r.llmScore != null ? r.llmScore : relevanceScore(c)) * 100) +
        (r.base != null ? " · author-affinity " + Math.round(r.base * 100) : "") + " · final = higher of the two");
    } else {
      lines.push("Author-affinity heuristic (model ranking pending or unavailable)");
    }
    return '<span class="pbo-rel pbo-rel-' + tier + (r.source === "llm" ? " pbo-rel-llm" : "") + '" title="' + esc(lines.join("\n")) + '"><i></i>' + pct + "</span>";
  }

  // ---------- card stars ----------
  // A focus helper: click a card's ★ to light it (gold) while the PR still
  // matters to you; click again to darken it. Stored per-browser in
  // cfg.stars. Stars AUTO-CLEAR when the PR reaches the merged column, so the
  // set only ever holds PRs that still exist on the board.
  function starKey(c) { return (c.repo || currentRepo()) + "#" + c.number; }
  function isStarred(c) { return !!(cfg.stars && cfg.stars[starKey(c)]); }
  function toggleStar(c) {
    var k = starKey(c);
    if (cfg.stars && cfg.stars[k]) delete cfg.stars[k];
    else { cfg.stars = cfg.stars || {}; cfg.stars[k] = 1; }
    saveInboxSoon(); // same debounced localStorage write the filters use
  }
  // Drop stars for PRs now merged, on any board (per-repo PR columns and the
  // "mine" panel). Runs after each good data load, so it works even while the
  // board is closed.
  function pruneMergedStars() {
    if (!data || !data.ok || !cfg.stars) return;
    var kill = {};
    (data.repos || []).forEach(function (rd) {
      if (!rd.ok) return;
      (((rd.columns || {}).merged) || []).forEach(function (c) { kill[rd.repo + "#" + c.number] = 1; });
    });
    if (data.mine && data.mine.ok) (((data.mine.columns || {}).merged) || []).forEach(function (c) {
      kill[(c.repo || "") + "#" + c.number] = 1;
    });
    var removed = false;
    for (var k in kill) if (cfg.stars[k]) { delete cfg.stars[k]; removed = true; }
    if (removed) { saveInboxSoon(); renderBoard(); }
  }

  function listHtml(shown, colKey, hadCards) {
    if (!shown.length) return '<div class="pbo-empty">' + (hadCards ? "no match" : "empty") + "</div>";
    return shown.map(function (c) { return cardHtml(c, colKey); }).join("");
  }

  function filterBarHtml() {
    var issue = boardMode === "issue";
    var f = inboxFilters();
    var drafts = issue
      ? ""
      : '<label class="pbo-f-check" title="Include draft pull requests"><input type="checkbox" data-inbox-drafts' + (f.drafts !== false ? " checked" : "") + ">draft</label>";
    var relevance = issue
      ? ""
      : '<label class="pbo-f-check" title="Sort the Inbox by how likely you are to care: author affinity from your recent reviews, refined by a model ranking of titles and your topics. Unscored PRs keep newest-first order below the scored ones."><input type="checkbox" data-inbox-relevance' + (f.relevance ? " checked" : "") + ">relevance</label>";
    // Host-side model state rides the repo snapshot: a quota outage or a
    // provider error leaves the heuristic scores in place and shows this hint.
    var rv = relevanceOn() ? ((repoData(currentRepo()) || {}).relevance || null) : null;
    var warn = rv && rv.state === "error"
      ? '<span class="pbo-rel-warn" title="' + esc("Model ranking unavailable — showing author-affinity scores only. " + (rv.model ? "(" + rv.model + ") " : "") + (rv.error || "")) + '">⚠ model</span>'
      : "";
    var noun = issue ? "issues" : "PRs";
    return '<div class="pbo-col-filter">' + drafts + relevance + warn +
      '<input class="pbo-f-input" type="text" data-inbox-author placeholder="@author" value="' + esc(f.author) + '" autocomplete="off" spellcheck="false" title="Only ' + noun + ' by this author (login substring, @ optional)">' +
      '<input class="pbo-f-input" type="text" data-inbox-keyword placeholder="keyword" value="' + esc(f.keyword) + '" autocomplete="off" spellcheck="false" title="Only ' + noun + ' whose title contains this text (or whose number contains it)">' +
      "</div>";
  }

  // Re-render ONLY the Inbox column's cards and count: a full renderBoard() on
  // every keystroke would replace the focused input and drop the caret.
  function refreshInboxColumn() {
    var colEl = document.querySelector('#pbo-body .pbo-col[data-col="inbox"]');
    if (!colEl) return;
    var raw = boardMode === "issue" ? issueInboxRaw : inboxRaw;
    var shown = inboxOrdered(inboxVisible(raw));
    var countEl = colEl.querySelector(".pbo-col-head .pbo-count");
    if (countEl) countEl.innerHTML = countHtml(shown.length, raw.length);
    var listEl = colEl.querySelector(".pbo-col-list");
    if (listEl) listEl.innerHTML = listHtml(shown, "inbox", raw.length > 0);
  }

  // Filters are a per-browser preference (like `sort`): localStorage only,
  // never the host-synced config, and debounced so typing writes once.
  function saveInboxSoon() {
    if (inboxSaveTimer) clearTimeout(inboxSaveTimer);
    inboxSaveTimer = setTimeout(function () {
      inboxSaveTimer = null;
      try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
    }, 400);
  }

  function renderBoard() {
    var tabs = document.getElementById("pbo-tabs");
    var body = document.getElementById("pbo-body");
    if (!body) return;
    // repo tabs: click to switch, hover shows × to remove (deletion lives here, not in the widget).
    // The "mine" tab (PRs I authored, all repos) sits after the repos — it's a
    // sibling destination, not part of the pr/issue mode toggle.
    if (tabs) {
      var th = "";
      var mineActive = boardMode === "mine";
      // Keep active refresh, retained stale cards and partial-data warnings
      // visible on every tab, not just the currently selected board.
      var refMap = {};
      ((data && data.repos) || []).forEach(function (r) { refMap[r.repo] = r; });
      cfg.repos.forEach(function (repo) {
        var act = !mineActive && repo === currentRepo();
        var st = refMap[repo];
        var mark = statusMark(st);
        th += '<span class="pbo-tab' + (act ? " pb-active" : "") + '" data-tab="' + esc(repo) + '" title="' + esc(repo) + '">' +
          esc(displayName(repo)) + mark +
          '<i class="pbo-tab-x" data-remove="' + esc(repo) + '" title="Stop monitoring ' + esc(repo) + '">×</i></span>';
      });
      var mineMark = statusMark(data && data.mine);
      th += '<span class="pbo-tab' + (mineActive ? " pb-active" : "") + ' pbo-tab-mine" data-tab-mine="1" title="Pull requests you authored (all repos)">mine' + mineMark + "</span>";
      th += '<span class="pbo-tab pbo-tab-add" data-tab-add="1" title="Add a repository">+</span>';
      tabs.innerHTML = th;
    }
    currentCards = {};
    if (!data) { body.innerHTML = '<div class="pbo-loading">Loading…</div>'; return; }
    if (!cfg.repos.length) { body.innerHTML = '<div class="pbo-error">No repositories yet: add one with + (e.g. octocat/hello-world)</div>'; return; }
    if (!data.ok) { body.innerHTML = '<div class="pbo-error">' + esc(data.error || "load failed") + "</div>"; return; }
    var repo = currentRepo();
    var rd = repoData(repo);
    var mineMode = boardMode === "mine";
    var issueMode = boardMode === "issue";
    var colsDef = mineMode ? MINE_COLS : (issueMode ? ISS_COLS : COLS);
    var columnsSrc = mineMode ? (data.mine && data.mine.ok && data.mine.columns) : (issueMode ? (rd && rd.issueColumns) : (rd && rd.columns));
    var modeBtn = document.getElementById("pbo-mode");
    if (modeBtn) {
      modeBtn.style.display = mineMode ? "none" : ""; // mine is a tab, not a mode
      modeBtn.textContent = issueMode ? "→ Pull requests" : "→ Issues";
    }
    var sub = document.getElementById("pbo-sub");
    var snapshot = mineMode ? data.mine : rd;
    // Repo/mine timestamps describe the cards; the envelope may only describe
    // the latest poll. Retained cards must never acquire that newer poll time.
    var generatedAt = snapshot && snapshot.generatedAt || (snapshot && !snapshot.stale ? data.generatedAt : "");
    var validTime = generatedAt && isFinite(Date.parse(generatedAt));
    var status = snapshotStatus(snapshot);
    if (sub) {
      sub.textContent = (mineMode ? "my pull requests" : repo + (issueMode ? " · issues" : " · pull requests")) + " · @" + data.user +
        (validTime ? " · data updated " + timeAgo(generatedAt) : " · data time unknown") + (status ? " · " + status : "");
      sub.title = (validTime ? "Data generated at " + generatedAt : "Data generation time unavailable") + (status ? " · " + status : "");
    }
    if (mineMode) {
      if (!data.mine) { body.innerHTML = '<div class="pbo-loading">Loading…</div>'; return; }
      if (!data.mine.ok) {
        body.innerHTML = loadingHtml("mine", data.mine); return;
      }
    } else {
      if (!rd) { body.innerHTML = '<div class="pbo-loading">Loading…</div>'; return; }
      if (!rd.ok) { body.innerHTML = loadingHtml(repo, rd); return; }
    }
    var html = status ? '<div class="pbo-loading" role="status" style="grid-column:1/-1;color:' +
      (snapshot.stale || snapshot.warning || snapshot.warnings && snapshot.warnings.length ? "#fbbf24" : "rgba(255,255,255,.65)") + '">' + esc(status) + "</div>" : "";
    // The triage controls live inside the Inbox header row on both the PR and
    // issue boards (the mine board has no inbox column).
    var triage = !mineMode;
    // A poll can land while a filter input has focus + a caret: remember both
    // before the DOM replacement below, then hand them back after it.
    var ae = document.activeElement, caret = null;
    if (triage && ae && ae.hasAttribute && (ae.hasAttribute("data-inbox-author") || ae.hasAttribute("data-inbox-keyword"))) {
      try { caret = ae.selectionStart; } catch (e) {}
    }
    colsDef.forEach(function (col) {
      var list = (columnsSrc && columnsSrc[col.key]) || [];
      list.forEach(function (c) {
        if (!mineMode) c.repo = repo;
        c.kind = mineMode || !issueMode ? "pr" : "issue";
        currentCards[(c.repo || "") + "#" + c.number] = c;
      });
      // First two columns support client-side sort toggling (new→old / old→new); others stay new→old
      var sortable = col.key === "waiting_me" || col.key === "waiting_author" || col.key === "waiting_reporter" || col.key === "waiting_others";
      var dir = sortDir(col.key);
      if (sortable) list = list.slice().sort(sortCompare(dir));
      var isInbox = !mineMode && col.key === "inbox";
      if (isInbox) { if (issueMode) issueInboxRaw = list; else inboxRaw = list; }
      var shown = isInbox ? inboxOrdered(inboxVisible(list)) : list;
      var sortBtn = sortable
        ? '<button class="pbo-sort" data-sort="' + col.key + '" title="' + esc(SORT_HELP[dir]) + '">' + SORT_LABEL[dir] + "</button>"
        : "";
      html += '<div class="pbo-col" data-col="' + col.key + '"><div class="pbo-col-head"><i style="background:' + col.color + '"></i>' +
        col.name + ' <span class="pbo-count">' + (isInbox ? countHtml(shown.length, list.length) : list.length) + "</span>" +
        sortBtn + (isInbox ? filterBarHtml() : "") + "</div>" +
        '<div class="pbo-col-list">' + listHtml(shown, col.key, list.length > 0) + "</div></div>";
    });
    body.innerHTML = html;
    if (caret !== null) {
      var back = body.querySelector(ae.hasAttribute("data-inbox-author") ? "[data-inbox-author]" : "[data-inbox-keyword]");
      if (back) {
        try { back.focus(); back.setSelectionRange(caret, caret); } catch (e) { back.focus(); }
      }
    }
  }

  // ---------- Waiting-on-me priority ----------
  // Column sort modes: new→old (default), old→new, and — for "waiting on me"
  // only — "priority": the host's score of which waiting PR to open first
  // (author activity, reason urgency, size, no other maintainer, CI/conflict/
  // draft gates). Weights come from the handling-order backtest.
  var SORT_LABEL = { new: "↓ new→old", old: "↑ old→new", priority: "★ priority" };
  var SORT_HELP = {
    new: "Newest activity first (click: oldest first)",
    old: "Oldest activity first (click: newest first, or priority on Waiting on me)",
    priority: "Priority: what it takes to clear the item (lines since your last review, CI, mergeable), author activity, reason, whether another maintainer is on it (click: newest first)"
  };
  function sortDir(key) {
    var d = (cfg.sort && cfg.sort[key]) || "new";
    if (d === "priority" && key !== "waiting_me") return "new"; // only that column is scored
    return d;
  }
  function nextSortDir(key, d) {
    if (d === "new") return "old";
    if (d === "old") return key === "waiting_me" ? "priority" : "new";
    return "new";
  }
  function sortCompare(dir) {
    return function (a, b) {
      if (dir === "priority") {
        var sa = (a.priority && a.priority.score) || 0, sb = (b.priority && b.priority.score) || 0;
        if (sb !== sa) return sb - sa;
      }
      return dir === "old" ? a.whenTs - b.whenTs : b.whenTs - a.whenTs;
    };
  }
  function priorityHtml(c, colKey) {
    var p = c.priority;
    if (!p || colKey !== "waiting_me" || boardMode !== "pr" || sortDir("waiting_me") !== "priority") return "";
    var pct = p.score;
    var tier = pct >= 70 ? "hi" : (pct >= 45 ? "mid" : "lo");
    var parts = p.parts || {};
    var lines = ["Priority " + pct + "/100"].concat(p.why || []);
    lines.push("clearable " + Math.round((parts.clearable || 0) * 100) + " · activity " + Math.round((parts.activity || 0) * 100) +
      " · urgency " + Math.round((parts.urgency || 0) * 100) + " · solo " + Math.round((parts.solo || 0) * 100) +
      ((parts.gate || 1) < 1 ? " · gate ×" + parts.gate : ""));
    return '<span class="pbo-rel pbo-rel-' + tier + ' pbo-pri" title="' + esc(lines.join("\n")) + '"><i></i>' + pct + "</span>";
  }

  // Add a repository to the watch list (widget + and board tab + both land here)
  function addRepo() {
    var repo = prompt("Repository to monitor (owner/name, e.g. octocat/hello-world)", "");
    if (repo === null) return;
    repo = repo.trim();
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) { toast("Repo must be owner/name; not added"); return; }
    if (cfg.repos.indexOf(repo) >= 0) { toast("Already monitoring " + repo); return; }
    cfg.repos.push(repo);
    activeRepo = repo;
    saveCfg();
    restartPolling();
    refresh(true, true);
  }

  // Remove happens only inside the board (tab ×), with a confirm, per design
  function removeRepo(repo) {
    if (!confirm("Stop monitoring " + repo + "?")) return;
    cfg.repos = cfg.repos.filter(function (r) { return r !== repo; });
    if (activeRepo === repo) activeRepo = cfg.repos[0] || "";
    try {
      var last = JSON.parse(localStorage.getItem(LAST_KEY) || "null");
      if (last && last.repos) { delete last.repos[repo]; localStorage.setItem(LAST_KEY, JSON.stringify(last)); }
    } catch (e) {}
    saveCfg();
    refresh(false, true);
  }

  // Workspace list from the GUI's own snapshot; label = name/title/cwd/id,
  // whichever the current wire exposes.
  function workspaceOptions() {
    var _ws2 = svc("workspaces");
    if (!CTX || !_ws2 || !_ws2.list) return [];
    var snap;
    try { snap = _ws2.list.getSnapshot(); } catch (e) { return []; }
    return ((snap && snap.items) || []).map(function (w, i) {
      return { n: i + 1, id: w.workspaceId, label: w.name || w.title || w.label || w.cwd || w.workspaceId };
    });
  }

  // Settings dialog: username → review workspace (repos are managed via + / tab ×)
  function openSettings() {
    var user = prompt("GitHub username (blank = use the gh login account)", cfg.user || "");
    if (user === null) return;
    cfg.user = user.trim();
    saveCfg();
    // Per-repo review workspaces: pick a repo, then a workspace for it.
    // No global default on purpose — every repo carries an explicit choice.
    var opts = workspaceOptions();
    var labelOf = function (id) {
      if (!id) return "(not set — cards open GitHub)";
      for (var j = 0; j < opts.length; j++) if (opts[j].id === id) return opts[j].label;
      return id;
    };
    var repoLines = cfg.repos.map(function (r, idx) {
      return (idx + 1) + ") " + displayName(r) + " → " + labelOf(cfg.workspaces[r]);
    }).join("\n");
    var target = prompt(
      "Review workspaces — where each repo's review sessions open:\n" +
      (repoLines || "(no repos)") + "\n" +
      "Set which? (a repo number; blank = keep)",
      ""
    );
    if (target !== null && target.trim() !== "") {
      target = target.trim();
      var repoIdx = /^\d+$/.test(target) ? Number(target) - 1 : -1;
      if (repoIdx >= 0 && repoIdx < cfg.repos.length) {
        var targetName = displayName(cfg.repos[repoIdx]);
        var curId = cfg.workspaces[cfg.repos[repoIdx]] || "";
        var cur = "";
        for (var k = 0; k < opts.length; k++) if (opts[k].id === curId) cur = String(opts[k].n);
        var pick = prompt(
          "Workspace for " + targetName + ":\n" +
          (opts.length ? opts.map(function (o) { return o.n + ") " + o.label; }).join("\n") : "(no workspaces found)") + "\n" +
          "Enter a number (blank = none: card clicks open GitHub)" +
          (cur ? "\nCurrent: " + cur : ""),
          cur
        );
        if (pick !== null) {
          pick = pick.trim();
          var id = "";
          if (/^\d+$/.test(pick) && opts[Number(pick) - 1]) id = opts[Number(pick) - 1].id;
          else {
            var byId = opts.filter(function (o) { return o.id === pick || o.label === pick; })[0];
            id = byId ? byId.id : "";
            if (pick && !byId) toast("No workspace matched \"" + pick + "\" — cleared");
          }
          if (id) cfg.workspaces[cfg.repos[repoIdx]] = id;
          else delete cfg.workspaces[cfg.repos[repoIdx]];
          saveCfg();
        }
      }
    }
    var ap = prompt(
      "Auto-send PR context when a new review session is created?\n" +
      "y = the agent summarizes what recently happened on the PR (events, not code) and then asks what you want to do\n" +
      "n = blank session; you type your own instructions\n" +
      "(the LLM session title derives from the first message, so 'y' also makes sessions searchable by PR number)\n" +
      "Current: " + (cfg.autoprompt === false ? "n" : "y"),
      cfg.autoprompt === false ? "n" : "y"
    );
    if (ap !== null) {
      ap = ap.trim().toLowerCase();
      cfg.autoprompt = !(ap === "n" || ap === "no" || ap === "0" || ap === "false");
      saveCfg();
    }
    // Inbox relevance ranking: which model re-ranks the Inbox, and the topics
    // that tell it what I care about. Both host-synced (the host runs the call).
    var rm = prompt(
      "Model for Inbox relevance ranking, as provider/model (e.g. zai-coding-cn/glm-5.3-flash).\n" +
      "Blank = your default chat model. 'off' = heuristic author-affinity only (no model calls).\n" +
      "Current: " + (cfg.relevanceModel ? cfg.relevanceModel : "(default)"),
      cfg.relevanceModel || ""
    );
    if (rm !== null) {
      rm = rm.trim();
      if (rm && !/^off$/i.test(rm) && !/^[A-Za-z0-9._-]+[/:].+$/.test(rm)) toast("Model must look like provider/model — not saved");
      else { cfg.relevanceModel = rm.slice(0, 120); saveCfg(); }
    }
    var ri = prompt(
      "Topics you care about (optional, free text — helps rank the Inbox), e.g.\n" +
      "\"inference, ZeRO offload, review tooling. Not CI or docs.\"",
      cfg.relevanceInterests || ""
    );
    if (ri !== null) {
      cfg.relevanceInterests = ri.trim().slice(0, 500);
      saveCfg();
    }
    restartPolling();
    refresh(true, true);
  }

  function openBoard(repo, mode) {
    var ov = ensureBoard();
    ov.classList.add("pb-show");
    if (repo && cfg.repos.indexOf(repo) >= 0) activeRepo = repo;
    if (mode === "issue" || mode === "pr" || mode === "mine") boardMode = mode;
    if (!cfg.repos.length) { addRepo(); return; } // first run: guide straight into setup
    refresh(false, true);
  }

  function ensureBoard() {
    var ov = document.getElementById("pr-board-overlay");
    if (ov) return ov;
    ov = document.createElement("div");
    ov.id = "pr-board-overlay";
    ov.innerHTML =
      '<div class="pbo-head"><span class="pbo-title">PR Board</span>' +
      '<span class="pbo-sub" id="pbo-sub"></span><span class="pbo-spacer"></span>' +
      '<button class="pbo-btn" id="pbo-mode" title="Switch between the pull-request and issue boards">→ Issues</button>' +
      '<span class="pbo-dwrap" title="Hide PRs and issues with no activity (any touch) for more than this many days. 0 = show everything."><input id="pbo-days" type="number" min="0" max="365" step="5" value="' + (isFinite(cfg.inactiveDays) ? cfg.inactiveDays : 30) + '">d</span>' +
      '<select id="pbo-interval">' +
      [1, 2, 5, 10, 30].map(function (m) {
        return '<option value="' + m + '"' + (m === cfg.interval ? " selected" : "") + ">" + m + " min poll</option>";
      }).join("") + "</select>" +
      '<button class="pbo-btn" id="pbo-cfg">Settings</button>' +
      '<button class="pbo-btn" id="pbo-refresh">Refresh</button>' +
      '<button class="pbo-btn" id="pbo-close">Close</button></div>' +
      '<div class="pbo-tabs" id="pbo-tabs"></div>' +
      '<div class="pbo-body" id="pbo-body"><div class="pbo-loading">Loading…</div></div>';
    document.body.appendChild(ov);
    ov.addEventListener("click", function (e) {
      // Blank areas close the board. The overlay itself is fully covered by its
      // children, so "blank" = structural, non-interactive elements hit exactly:
      // the body grid, a column's empty stretch, an "empty" placeholder, or the
      // tab bar's leftover space. Exact target checks (not closest) so clicks on
      // cards/buttons inside those containers never match this branch. The card
      // list wrapper is included so the gaps BETWEEN cards stay "blank" too.
      var t = e.target;
      if (t === ov || t.id === "pbo-body" || (t.classList && (t.classList.contains("pbo-col") || t.classList.contains("pbo-col-list") || t.classList.contains("pbo-empty") || t.classList.contains("pbo-tabs")))) {
        ov.classList.remove("pb-show");
        return;
      }
      var ghEl = e.target.closest && e.target.closest("[data-gh]");
      if (ghEl) { e.stopPropagation(); e.preventDefault(); window.open(ghEl.getAttribute("data-gh"), "_blank"); return; }
      var rmEl = e.target.closest && e.target.closest("[data-remove]");
      if (rmEl) { e.stopPropagation(); removeRepo(rmEl.getAttribute("data-remove")); return; }
      var tabAddEl = e.target.closest && e.target.closest("[data-tab-add]");
      if (tabAddEl) { e.stopPropagation(); addRepo(); return; }
      var tabMineEl = e.target.closest && e.target.closest("[data-tab-mine]");
      if (tabMineEl) { e.stopPropagation(); boardMode = "mine"; renderBoard(); return; }
      var tabEl = e.target.closest && e.target.closest("[data-tab]");
      if (tabEl) { activeRepo = tabEl.getAttribute("data-tab"); boardMode = "pr"; renderBoard(); return; }
      var sortEl = e.target.closest && e.target.closest("[data-sort]");
      if (sortEl) {
        var sortKey = sortEl.getAttribute("data-sort");
        cfg.sort = cfg.sort || {};
        cfg.sort[sortKey] = nextSortDir(sortKey, cfg.sort[sortKey]);
        saveCfg();
        renderBoard();
        return;
      }
      var claimEl = e.target.closest && e.target.closest("[data-claim]");
      if (claimEl) {
        e.stopPropagation();
        var num = parseInt(claimEl.getAttribute("data-claim"), 10);
        claimEl.disabled = true;
        claimEl.textContent = "Requesting…";
        api("/api/pr-board/watch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: currentRepo(), user: cfg.user, number: num })
        }).then(function (v) {
          if (v.ok) { toast("PR #" + num + " added to your review queue"); refresh(true, true); }
          else { toast("Claim failed: " + (v.error || "unknown error")); claimEl.disabled = false; claimEl.textContent = "I'll review"; }
        }).catch(function () { claimEl.disabled = false; claimEl.textContent = "I'll review"; });
        return;
      }
      // Star toggle: flip cfg.stars and update the DOM in place (class swap
      // only — a full renderBoard() would rewrite the Inbox inputs and drop
      // any caret mid-typing).
      var starEl = e.target.closest && e.target.closest("[data-star]");
      if (starEl) {
        e.stopPropagation();
        e.preventDefault();
        var skey = starEl.getAttribute("data-star");
        var nowOn = !(cfg.stars && cfg.stars[skey]);
        if (nowOn) { cfg.stars = cfg.stars || {}; cfg.stars[skey] = 1; }
        else if (cfg.stars) delete cfg.stars[skey];
        saveInboxSoon();
        starEl.classList.toggle("pb-on", nowOn);
        starEl.title = (nowOn ? "Unstar" : "Star") + " — mark this PR to find it fast";
        starEl.setAttribute("aria-pressed", nowOn ? "true" : "false");
        var cardHost = starEl.closest && starEl.closest(".pbo-card");
        if (cardHost) cardHost.classList.toggle("pb-starred", nowOn);
        return;
      }
      // Card click: jump into the review session for this PR (open or create).
      var cardEl = e.target.closest && e.target.closest(".pbo-card");
      if (cardEl) {
        var cn = parseInt(cardEl.getAttribute("data-num"), 10);
        var cardObj = currentCards[(cardEl.getAttribute("data-repo") || "") + "#" + cn];
        if (cardObj) openReviewSession(cardObj);
        else if (cardEl.dataset && cardEl.dataset.url) window.open(cardEl.dataset.url, "_blank");
      }
    });
    // Inbox triage filters (PR and issue boards share the markup, each board
    // keeps its own state): delegated, because the filter row is rebuilt by
    // every renderBoard(). Typing rewrites only the Inbox column's card list,
    // so the focused field and its caret survive.
    ov.addEventListener("input", function (e) {
      var t = e.target;
      if (!t || !t.hasAttribute) return;
      var f = inboxFilters();
      if (t.hasAttribute("data-inbox-drafts")) cfg.inbox.drafts = !!t.checked;
      else if (t.hasAttribute("data-inbox-relevance")) cfg.inbox.relevance = !!t.checked;
      else if (t.hasAttribute("data-inbox-author")) f.author = t.value;
      else if (t.hasAttribute("data-inbox-keyword")) f.keyword = t.value;
      else return;
      refreshInboxColumn();
      saveInboxSoon();
    });
    document.getElementById("pbo-close").onclick = function () { ov.classList.remove("pb-show"); };
    document.getElementById("pbo-refresh").onclick = function () { refresh(true, true); };
    document.getElementById("pbo-cfg").onclick = openSettings;
    document.getElementById("pbo-mode").onclick = function () {
      boardMode = boardMode === "issue" ? "pr" : "issue";
      renderBoard();
    };
    document.getElementById("pbo-days").onchange = function () {
      var n = parseInt(this.value, 10);
      if (!isFinite(n) || n < 0) n = 30;
      if (n > 365) n = 365;
      this.value = n;
      cfg.inactiveDays = n;
      saveCfg();
      refresh(false, true); // new days value rides the request; host cache is keyed by it
    };

    // Horizontal pan for the narrow single-row layout: touch pans natively via
    // overflow-x, so this only handles mouse pointers — drag anywhere on the
    // body (except form controls) to scroll sideways. A drag that moved more
    // than a few px swallows the following click so releasing over a card
    // doesn't trigger a session jump.
    var panState = null, panMoved = false;
    var bodyEl = document.getElementById("pbo-body");
    var swallowClick = function (e) {
      bodyEl.removeEventListener("click", swallowClick, true);
      if (panMoved) { e.stopPropagation(); e.preventDefault(); }
    };
    bodyEl.addEventListener("pointerdown", function (e) {
      bodyEl.removeEventListener("click", swallowClick, true);
      panMoved = false;
      if (e.pointerType === "touch") return;
      if (e.target.closest && e.target.closest("button,a,select,input,textarea")) return;
      panState = { x: e.clientX, left: bodyEl.scrollLeft };
    });
    document.addEventListener("pointermove", function (e) {
      if (!panState) return;
      var dx = e.clientX - panState.x;
      if (!panMoved && Math.abs(dx) > 6) { panMoved = true; bodyEl.classList.add("pbw-panning"); }
      if (panMoved) bodyEl.scrollLeft = panState.left - dx;
    });
    document.addEventListener("pointerup", function () {
      if (panState && panMoved) bodyEl.addEventListener("click", swallowClick, true);
      panState = null;
      bodyEl.classList.remove("pbw-panning");
    });
    document.getElementById("pbo-interval").onchange = function () {
      cfg.interval = parseInt(this.value, 10) || 5;
      saveCfg();
      restartPolling();
    };
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") ov.classList.remove("pb-show");
    });
    return ov;
  }

  function restartPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    // Adaptive cadence: while any repo's paced refresh cycle is still draining
    // (data.updating, set host-side) poll every 5s so the cold-start progress
    // indicators visibly tick and each repo streams onto the board the moment
    // its cycle completes; otherwise poll at most every minute (a cache read
    // on the host — new cycles are separately floored at 3 minutes, so this
    // cadence costs nothing against the search quota) so the sidebar stays
    // fresh without opening the dashboard.
    var idle = Math.min((cfg.interval || 5) * 60000, 60000);
    var delay = (data && data.updating) ? 5000 : idle;
    pollTimer = setTimeout(function () {
      // Re-arm FIRST: whatever happens below (a throwing handler, a hung
      // fetch, background-tab timer throttling) the chain itself survives —
      // next-tick-after-work scheduling died silently the first time anything
      // slipped, freezing the widget until a manual refresh.
      pollTimer = null;
      restartPolling();
      try { pullCfg(); } catch (e) {} // converge on config edited from another device
      try { pullBindings(); } catch (e) {}
      refresh(false, false);
    }, delay);
  }

  // Background tabs get their timers heavily throttled; catch up the moment
  // the page is visible again instead of waiting out the rest of an interval.
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && !busy) refresh(false, false);
  });

  function floatPill() {
    if (document.getElementById("pr-board-widget")) return;
    var w = document.createElement("div");
    w.id = "pr-board-widget";
    w.style.cssText = "position:fixed;left:14px;bottom:14px;z-index:2147482000;padding:7px 12px;border-radius:10px;background:#1f6feb;color:#fff;box-shadow:0 4px 14px rgba(0,0,0,.35)";
    w.innerHTML = widgetHtml();
    w.addEventListener("click", widgetClick);
    document.body.appendChild(w);
  }

  // Pill mode: keep probing for the sidebar and embed once it appears (SPA late render)
  var embedTimer = null;
  function watchForSidebar() {
    if (embedTimer) return;
    var tries = 0;
    embedTimer = setInterval(function () {
      if (++tries > 80) { clearInterval(embedTimer); embedTimer = null; return; }
      var sidebar = findSidebar();
      if (sidebar) {
        clearInterval(embedTimer);
        embedTimer = null;
        mountInSidebar(sidebar);
      }
    }, 3000);
  }

  var sidebarTries = 0;
  function init() {
    if (document.getElementById("pr-board-widget")) return;
    var sidebar = findSidebar();
    if (!sidebar) {
      // Sidebar not rendered yet: retry ~12s, then fall back to a corner pill and keep watching
      if (++sidebarTries > 15) {
        floatPill();
        watchForSidebar();
        restartPolling();
        pullCfg();
        pullBindings();
        refresh(false, true);
        return;
      }
      setTimeout(init, 800);
      return;
    }
    mountInSidebar(sidebar);
    restartPolling();
    pullCfg();
    pullBindings();
    refresh(false, true);
  }

  // Alt+P always opens the board, even if the widget failed to render
  function bindHotkey() {
    document.addEventListener("keydown", function (e) {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "p" || e.key === "P")) {
        e.preventDefault();
        var shown = document.getElementById("pr-board-overlay");
        if (shown && shown.classList.contains("pb-show")) shown.classList.remove("pb-show");
        else openBoard();
      }
    });
  }

  function injectStyle() {
    if (document.getElementById("pr-board-style")) return;
    var st = document.createElement("style");
    st.id = "pr-board-style";
    st.textContent = CSS_TEXT;
    document.head.appendChild(st);
  }

  // Resolve a cordis service dynamically. rc hosts keyed service-waiting on
  // the manifest package-inject list this plugin deliberately omits (the
  // runtime package id no longer exists on alpha hosts), so the property
  // accessors may be absent even though the service is provided — fall back
  // to ctx.get(name), the access dshmarket uses for connection.
  function svc(name) {
    if (!CTX) return null;
    try {
      if (CTX[name]) return CTX[name];
    } catch (e) {}
    // A throwing property getter must not skip the independent get fallback.
    try {
      if (typeof CTX.get === "function") return CTX.get(name) || null;
    } catch (e) {}
    return null;
  }

  // Failure diagnostics for the service guards: what the loader actually
  // handed us, whether ctx.get exists, and how each resolution path answers.
  // Surfaced in the toast (compact) and console.error (full) so a broken
  // host is identifiable from the report alone.
  function svcDiag() {
    var d = { ctx: !!CTX, get: "n", wsProp: "n", uiWs: "n", ss: "n", keys: "" };
    try { d.keys = Object.keys(CTX || {}).join(","); } catch (e) { d.keys = "?"; }
    try { d.get = typeof (CTX && CTX.get) === "function" ? "y" : "n"; } catch (e) {}
    try { d.wsProp = CTX && CTX.workspaces ? "y" : "n"; } catch (e) { d.wsProp = "e"; }
    try { d.uiWs = svc("uiWorkspace") ? "y" : "n"; } catch (e) { d.uiWs = "e"; }
    try { d.ss = svc("sessions") ? "y" : "n"; } catch (e) { d.ss = "e"; }
    return d;
  }

  function apply(ctx) {
    CTX = ctx;
    // One-shot dump: if services ever go missing again, the console names
    // exactly what this host's loader handed us.
    try { console.info("[pr-board] apply ctx keys:", Object.keys(ctx)); } catch (e) {}
    injectStyle();
    bindHotkey();
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
  }

  window.__ModuleLoader__.load({
    id: "dsh-pr-board",
    factory: function () {
      var module = { exports: {} };
      var exports = module.exports;
      Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
      exports.name = name;
      exports.inject = inject;
      exports.apply = apply;
      return module.exports;
    }
  });
})();
