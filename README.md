# dsh-pr-board

Maintainer PR review queue board for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).
It answers one question: **which PRs need me, right now?**

一个为 DeepSeek Harness 做的**维护者 PR 看板**：回答一个问题——**现在哪些 PR 在等我？**

![PR Board with example data](docs/pr-board.png)

*The board shown with example data — the repository, authors, PR numbers and
titles are all fictional, and the image carries an EXAMPLE stamp.
· 图中的仓库、作者、PR 编号与标题均为虚构，图上带有 EXAMPLE 水印。*

<img src="docs/pr-board-sidebar.png" width="316" alt="PR Board sidebar counters with example data">

*The same example data in the sidebar: one PR row and one indented issue row
per repository (me / author / ready / inbox, then me / reporter / inbox — the
screenshot predates the issue inbox count), plus a `mine` row for PRs you
authored. · 同一套示例数据在侧边栏里的样子：每个仓库一行
PR 计数 + 一行缩进的 issue 计数（等我 / 等作者 / 可合并 / 待分诊，然后是等我 /
等报告者 / 待分诊；截图拍摄于 issue 待分诊计数上线之前），外加一行 `mine`
表示你自己提的 PR。*

---

## Why / 解决什么问题

Reviewing PRs is a queue-management problem. GitHub's native views don't tell you:
"the author just pushed a fix after my change request — it's back on your plate".
This board classifies every PR you're involved in into five states and **detects the
moment a PR moves back to you**.

Review PR 本质是队列管理。GitHub 原生界面无法直接告诉你"作者刚在你 request changes
之后推了新提交，又该你出手了"。本插件把你参与的每个 PR 归入五种状态，并**在 PR
回到你手上的一刻提醒你**。

## The five states / 五种状态

| Column / 列 | Meaning / 含义 | How it's decided / 判定依据 |
| --- | --- | --- |
| **Waiting on me** 等我行动 | Your move / 该你出手 | Review requested with no substantive word from you yet; or the author pushed/replied after your last action; or new commits landed after your approval. Your own substantive comment holds the ball with the author — emoji-only / "+1"-style comments don't count on either side |
| **Waiting on author** 等作者行动 | Their move / 等作者 | You (or another maintainer) requested changes and the author has been quiet since; approved but draft or conflicting |
| **Ready to merge** 可合并 | Green light / 绿灯 | `reviewDecision = APPROVED`, mergeable, not draft — or in a merge queue, or auto-merge armed with nothing blocking (blocked auto-merge waits on the author) |
| **Merged** 已合并 | Done / 完成 | Recently merged PRs you reviewed |
| **Inbox** 新 PR 待分诊 | New & unclaimed | Newest open PRs you haven't touched — one click ("我来 review") adds you as reviewer |

Transition detection: when a PR crosses **author → you** (author responded, or
re-requested your review), you get a toast and the sidebar widget pulses.
Status-quo polling keeps the board fresh (interval configurable: 1–30 min).

## Issue board / Issue 看板

Each monitored repo gets a second sidebar row (indented, `iss` tag) with issue
counters (waiting on me / waiting on reporter / inbox); clicking it opens a
four-column **issue board**: **Waiting on me** (the reporter replied after your
last comment, or you're assigned/mentioned with nothing from you yet),
**Waiting on reporter** (you hold the last word), **Inbox** (the newest open
issues you haven't been assigned, mentioned on, or commented on — the same
triage pool idea as the PR board, with **author** and **keyword** substring
filters in its header; issues are never drafts, so there is no draft switch
and no "I'll review" button), and **Recently closed** (closed within 14 days,
regression watch). Third-party comments don't pull a thread back to you — only
the reporter's do. Card clicks open or start a review conversation exactly
like PR cards.

每个监控仓库在侧边栏多一行缩进的 issue 计数（`iss` 标签，等我 / 等报告者 /
待分诊），点开是四列 issue 看板：等我行动 / 等报告者 / 待分诊 / 最近关闭。
待分诊列列出你还没被 assign、没被 @、也没评论过的最新 open issue，表头带
**作者** 与 **关键字** 两个过滤框（与 PR 看板同款语义：只在宿主已抓取的候选池
里过滤，不额外请求）；issue 没有 draft 概念，所以没有 draft 开关，也没有
"I'll review" 按钮。只有报告者的回复会把线程拉回"等我"；第三方评论不会。
点卡片同样进入/新建对应会话。

状态迁移检测：当 PR 从"等作者"切到"等你"（作者回复 / 重新 request 你 review）时弹
toast 提醒、侧边栏小部件闪烁；轮询间隔 1–30 分钟可配。

## Requirements / 依赖

- The DSH **host** machine has the [GitHub CLI](https://cli.github.com/) (`gh`)
  installed and **authenticated** (`gh auth login`). The plugin shells out to `gh`
  for search + GraphQL queries, so it respects your `gh` token scopes and GitHub's
  rate limits. If `gh` is missing or logged out, the board shows a setup hint
  instead of raw errors.
- DSH web profile (GUI). This plugin is a web-profile client plugin.

DSH 宿主机上需安装并登录 `gh`；插件通过 `gh` 的 search + GraphQL 查询取数，
速率限制遵循你 gh token 的配额。若 `gh` 缺失或未登录，看板会显示安装/登录
指引而不是原始报错。

## Install / 安装

```bash
dsh plugin --profile web add github:delock/dsh-pr-board
```

(or publish to npm and `dsh plugin --profile web add dsh-pr-board`)

Then restart the web profile and refresh the page.

## Configure / 配置

1. Click the **PR Board** widget at the bottom of the sidebar (or press
   **Alt+P**). On first open you're prompted to add a repository
   (`owner/name`, e.g. `octocat/hello-world`).
2. **Multiple repositories**: the widget lists every monitored repo with its
   own Me / Author / Ready / Inbox counters. The **+** button in the widget header
   (or on the board's tab bar) adds another repo; hovering a tab in the board
   shows an **×** to stop monitoring it (removal lives inside the board only).
   Repos are identified by short name, falling back to the full `owner/name`
   when two monitored repos share a name.
3. **GitHub username** — set via **Settings**; leave blank to auto-use the
   `gh` login account (one identity across all repos).
4. **Review workspaces** — also in **Settings**, configured per repo with no
   global default: every repo carries an explicit workspace, and repos
   without one open their cards on GitHub. When set, clicking a PR card
   jumps into the matching conversation inside DSH. Sessions are matched
   through a local PR→session binding table first, then by title search
   (`repo#N`, which works once a session's LLM-generated title exists); a
   miss creates a new session in the configured workspace, binds it, and —
   unless auto-prompt is off — sends it a first message naming the PR plus
   the board's own snapshot (state, CI, flags), asking it to summarize what
   has recently happened on the PR (events and standing, not a code
   walkthrough) and then ask what you'd like to do. That first message is
   also what generates the session title. With no workspace set (or via the
   per-card **↗** button) cards open GitHub.
5. Config is shared across devices: account-wide fields (repos, username,
   review workspace, auto-prompt, inactivity window) sync to the host
   (`~/.dsh/pr-board.config.json`); each browser keeps only its poll
   interval. A new device picks the config up on first load; edits converge
   on every poll.

配置跨设备共享：账号级字段（仓库列表、用户名、review workspace、自动
prompt、不活跃天数）同步到 host（`~/.dsh/pr-board.config.json`），每个浏览器
只保留自己的轮询间隔。新设备首次打开即继承配置，改动在每次轮询时收敛。

## How states are computed / 状态如何计算

For every open PR you have reviewed / commented on / been requested on, the host
fetches via GraphQL: `reviewDecision`, `mergeable`, draft flag, last commit time,
and the full review + comment timeline. Then:

- Your last action time vs the author's last activity time → who moved last
- Your approval timestamp vs the last commit timestamp → did new code land after
  your OK
- Other maintainers' change requests count as "waiting on author" too

对每个你参与过的 open PR，host 端经 GraphQL 取 `reviewDecision`、`mergeable`、
draft 标记、最后提交时间及完整 review/评论时间线，据此计算"双方最后动作"、
"批准后有无新提交"、"其他 maintainer 是否提过修改意见"等，得出最终分类。

## Author responsiveness / 作者活跃度提示

Cards in **involved** columns (PR: **Waiting on me**, **Waiting on author**,
**Ready to merge**; Issue: **Waiting on me**, **Waiting on reporter** — never
Inbox, Merged, Recently closed, or `mine`) tint the `@author` handle so
reviewers can gauge roughly how soon a comment is likely to get a reply:

- **Green `@author`** — recently active on GitHub (likely fast reply, ~hours–1d)
- **Amber `@author`** — active within the last week or two (likely a few days)
- **Muted gray `@author`** — low recent public GitHub activity (may reply
  slowly, or work mostly in private repos)
- **Orange `@author` + `busy`** — the author's GitHub status marks limited
  availability (OOO / busy)

Hover `@author` for the underlying facts: 30-day GitHub contribution cadence,
GitHub status message/expiry, and — when prior review rounds exist on this
PR/issue — the author's median observed turnaround time on the thread. Author
profiles are deduplicated across columns/repos, fetched in small GraphQL
batches, cached for 45 minutes, and degrade silently on failure.

**已参与列**的卡片（PR 的 **Waiting on me / Waiting on author / Ready to
merge**，以及 Issue 的 **Waiting on me / Waiting on reporter**；不包含
Inbox、Merged、Recently closed 和 `mine`）会按作者近期活跃度给 `@author`
着色，帮助 reviewer 大致判断留 comment 后多久可能收到回复：

- **绿色 `@author`** — 近期高频活跃（大概率几小时～1 天内回复）
- **黄色 `@author`** — 近 1–2 周有活动（通常几天内）
- **暗灰色 `@author`** — 近期公开活动较少（可能回复较慢，或主要在私有库工作）
- **橙色 `@author` + `busy`** — 作者在 GitHub 设置了忙碌/休假（limited availability）状态

鼠标悬停在 `@author` 上可查看具体依据：近 30 天 GitHub 活跃天数与贡献数、
GitHub 状态文案/截止时间，以及本 PR/issue 上已观测到的作者历史平均回复耗时。
作者信息按登录名去重批量经 GraphQL 查询并缓存 45 分钟，查询失败时静默降级、
不影响看板刷新。

## Inbox filters / Inbox 过滤

The Inbox column carries three triage controls at the right end of its **header
row**, after the "Inbox <n>" label — a **draft** checkbox (uncheck to hide draft
PRs), an **@author** field (login substring, `@` optional) and a **keyword**
field (title substring, or a PR number). Sitting inline means they add no
vertical space and every column's header and first card stay on one line. They
narrow the cards the host already delivered, so typing is instant and costs no
GitHub API calls. The header count switches to **shown/total** while anything is
hidden, and the column shows "no match" instead of an empty inbox when
everything is filtered away. Filters are a per-browser view preference (like the
sort toggle), stored in `localStorage`; they do not sync to the host and do not
change the sidebar counters.

Caveat: the host fetches the **newest 100 open PRs** as the inbox candidate
pool (`INBOX_POOL` in `index.js`), so filters refine that pool — they cannot
surface a PR outside it. The search API serves 100 per page, so this pool costs
exactly **one** search request per refresh cycle — the same single request the
old 40-item pool cost — and it needs no GraphQL detail calls.

Inbox 列的**列头行**右端、紧跟 "Inbox <n>" 之后有三个分诊控件：**draft** 勾选框
（取消勾选即隐藏 draft PR）、**@author** 输入框（作者登录名子串，可省略 `@`）和
**keyword** 输入框（标题子串，或 PR 编号）。放在同一行意味着它们不占额外竖向
空间，五列的列头与首张卡片始终对齐。它们只过滤 host 已取回的卡片，输入即时生效、
不消耗 GitHub API。有内容被隐藏时列头计数变成 **显示数/总数**；全部被过滤掉时
显示 "no match" 而不是空 inbox。过滤条件属于每个浏览器的显示偏好（和排序开关
一样），存在 `localStorage`，不同步到 host，也不改变侧边栏计数。

注意：host 以**最新的 100 个 open PR**（`index.js` 的 `INBOX_POOL`）作为 inbox
候选池，过滤只在这个池子里收窄，无法捞出池外的 PR。搜索 API 每页最多 100 条，
所以这个池子正好**一次** search 请求（和原来 40 条池子一样，不额外多花），
且不需要 GraphQL 详情调用。

## Update failures / 更新故障

A GraphQL error in one PR's review timeline no longer discards the entire
repository update. Healthy cards and Inbox still refresh; the affected PR is
retried once for GitHub internal errors, then reported in a **Partial update**
warning. If a previous classification exists, it is retained for that PR rather
than guessing from an incomplete timeline. Dormant PRs/issues are filtered before
requesting their details.

The one exception: when the only damage is an unreadable review node (for
example a review whose author account was deleted — GitHub returns the PR intact
but a `null` review), the PR is still classified from the readable timeline and
its card carries a **review data partial** badge. Refusing the whole PR used to
hide it from the board entirely, which is worse than a slightly incomplete
review history.

If a whole refresh fails, the browser keeps its last good cards but marks the
view **stale** with the error and the actual snapshot time. Data requests time out
after 30 seconds so a hung connection cannot permanently block future polls.

如果某个 PR 的 review 时间线路由出错，不再丢弃整个仓库的更新：正常卡片与
Inbox 继续刷新；GitHub 内部错误仅重试受影响的 PR 一次，持续失败则显示
**Partial update** 警告，有旧分类时保留而不根据残缺时间线猜测。
例外情况：如果唯一损坏的是一条读不出的 review 节点（例如 review 作者账号已删除，
GitHub 返回该节点为 `null` 而 PR 其余数据完好），仍用可读时间线分类，并在卡片上标
**review data partial**。否则整条 PR 会从看板消失，比 review 历史略有缺失更糟。

整轮取数失败时保留旧卡并显示 **stale**、失败原因和真实快照时间；请求超时后轮询会继续重试。

Run the offline behavioral tests with `npm test` (Node.js, no dependencies or
GitHub credentials required). · 用 `npm test` 运行离线行为测试，无需额外依赖或 GitHub 登录。

## Privacy / 隐私

All queries run locally through your own `gh` CLI. No third-party service, no
telemetry, no data leaves your machine except GitHub API calls.

所有查询经本机 `gh` CLI 完成，无第三方服务、无遥测。

## License / 许可

[MIT](./LICENSE)
