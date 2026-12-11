# Team & PR rules

| Agent | Role | Permissions |
|---|---|---|
| @orchestrator (main agent) | Plan, stages, merges, clock, checks, final report | Only agent who merges to `main` |
| @research-arch | Mesh vs SFU (LiveKit/mediasoup), scaling, codecs | Read-only research, returns text |
| @research-ux | Zoom/Meet comparison, flows, feature matrix, "beat Zoom at X" | Read-only research |
| @research-sec | TURN/coturn, HTTPS, room PIN/tokens, XSS/rate-limit, privacy, browser matrix | Read-only research |
| @worker-backend | Protocol PR, signaling server, rooms/chat relay, TURN config | Edit on feature branch only |
| @worker-frontend | Join UI, media devices, grid, screen share, chat/reactions | Edit on feature branch only |
| @worker-qa | Playwright evals, perf measurements, screenshots | Edit on feature branch only |
| @reviewer | Per-PR review: diff, tests, security checklist | Read-only; comments on PR only |

## PR loop

1. Worker: branch `feat/<slug>` (isolated worktree), small commits
   (`feat:`, `fix:`, `docs:`, `test:`), push, open PR with summary + test report.
2. Reviewer: `gh pr view/diff`, runs tests in a temp checkout, submits GitHub
   review — approve, or request changes with an exact fix list.
3. Orchestrator merges (squash, delete branch) only on approval.
4. Fixes: same worker, same branch, new commits → PR updates → re-review.

## Stage gates (exit criteria, not just clocks)

- Stage 1 exit: decision doc merged (mesh vs LiveKit spike result).
- Stage 2 exit: 2 clients see/hear each other (automated eval).
- Stage 3 exit: screen share + chat work between 2 clients (automated eval).
- Stage 4 exit: eval suite green, numbers recorded in `docs/EVAL_RESULTS.md`.

## Priority cut list (when behind, drop in this order)

- Must: join-by-link, audio/video, mute/camera toggles, chat, reconnect basics.
- Should: screen share, reactions/hand-raise, stats panel, keyboard shortcuts.
- Drop first: cloud recording, virtual backgrounds, breakout rooms, PSTN.
