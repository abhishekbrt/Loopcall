# LoopCall

Instant browser video calling — join a room from a link, no install, no account.
Built in stages by an agent software team (orchestrator + workers + independent
reviewer) through a strict PR loop. Target of this 3-hour build: a polished,
working WebRTC calling app that beats Zoom-style tools where it counts for a
quick call — join speed, first-frame time, simplicity — with honest measured
limits documented in `docs/EVAL_RESULTS.md` at the end.

> Working name only — not affiliated with Zoom.

## Status

Stage 0 (setup) in progress. See `docs/TEAM.md` for the team and PR rules,
`PROTOCOL.md` for the signaling contract, `docs/ARCHITECTURE.md` for the
mesh-vs-SFU decision gate.

## Run (once Stage 2 lands)

```bash
npm install
npm start          # http://localhost:3000
```

Open the same room link in two browsers: `http://localhost:3000/r/<roomId>`.

## Team workflow (no direct pushes to `main`)

1. Worker creates branch `feat/<slug>` in an isolated worktree, commits in
   small logical commits, pushes, opens a PR.
2. Reviewer (separate agent, read-only) reviews the diff, runs tests/evals,
   and either approves or requests changes with an exact fix list on the PR.
3. Orchestrator merges only on approval (squash), deletes the branch.
4. Fixes happen on the same branch; the PR updates automatically.

## Layout (planned)

- `server.js` — signaling + static server (WebSocket rooms, chat relay)
- `public/` — browser client (join screen, call grid, devices, chat)
- `test/` — automated evals (Playwright, fake-media multi-client)
- `docker-compose.yml` — app + coturn TURN (when added)
- `docs/` — research, architecture decisions, eval results
