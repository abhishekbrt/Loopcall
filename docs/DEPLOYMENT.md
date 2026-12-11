# Deploying LoopCall (production VM stack)

> **NOT YET DEPLOYED.** This document and the configs in `deploy/` make a
> deployment *ready* — they have not been run against a public VM, domain,
> or real clients. A live deployment still needs: a Linux VM with a public
> IP, a domain you own with DNS pointed at that VM, and the verification
> checklist below (§5) executed on real devices/networks. Nothing in this
> PR changes the supported local demo path in [`README.md`](../README.md).

## 1. Pattern and sources

The stack follows LiveKit's official self-hosting VM guidance:

| Source | What was taken from it |
|---|---|
| <https://docs.livekit.io/transport/self-hosting/vm/> | Docker Compose + Caddy stack shape (`livekit/generate` emits `caddy.yaml`, `docker-compose.yaml`, `livekit.yaml`, `redis.conf`); all services `network_mode: host`; Caddy provisions certs automatically (Let's Encrypt/ZeroSSL) once DNS points at the VM; firewall list; "certificate obtained successfully" log check; upgrade = change the `livekit/livekit-server:v…` image tag |
| <https://docs.livekit.io/transport/self-hosting/deployment/> | Production `livekit.yaml` keys (`port`, `rtc.tcp_port`, `port_range_start/end`, `use_external_ip`, `turn.enabled/domain/tls_port`); embedded TURN is the supported path (auth integrated with signaling — only already-signaled clients can use it); TURN/TLS example `tls_port: 5349` with `cert_file`/`key_file` when TLS is terminated in LiveKit; "host networking should be used" for Dockerized LiveKit |
| <https://github.com/livekit/livekit/blob/master/config-sample.yaml> | Exact `turn:` keys on server 1.14.x: `enabled`, `tls_port` (default 5349), `udp_port` (default 3478), `domain`, `cert_file`/`key_file` (or `LIVEKIT_TURN_CERT`/`LIVEKIT_TURN_KEY` env vars), and `external_tls` (only when an L4 proxy in front terminates TLS) |
| <https://hub.docker.com/r/livekit/livekit-server/tags> + <https://github.com/livekit/livekit/releases/tag/v1.14.0> | `livekit/livekit-server:v1.14.0` exists and matches the binary this repo pins in `scripts/setup-livekit.sh` |

Architecture (single VM):

```
                         public internet
  browser ──https://app.DOMAIN──────► Caddy :443 ──► app:3000        (compose bridge)
  browser ──wss://livekit.DOMAIN────► Caddy :443 ──► host.docker.internal:7880
                                                             (LiveKit, host network)
  browser ──direct media──► LiveKit host ports: 50000-60000/udp, 7881/tcp
  browser ──TURN/UDP──────► LiveKit embedded TURN :3478/udp
  browser ──TURN/TLS──────► LiveKit embedded TURN :5349/tcp
                            (TLS terminated by LiveKit with the cert/key
                             Caddy provisioned for turn.DOMAIN)
```

There is deliberately **no coturn service**. LiveKit's embedded TURN server
is the documented client path: the SDK receives TURN credentials over the
authenticated signaling connection, so a separate coturn would need its own
credential provisioning that `livekit-client` would not automatically use
(the server config has an optional `rtc.turn_servers` list for external
TURN, but embedded TURN makes it unnecessary —
<https://docs.livekit.io/transport/self-hosting/deployment/>). Adding an
unused coturn container would only add an untested attack surface.

## 2. Prerequisites

- **Linux VM with a public IP** (host networking is Linux-only; Docker
  Desktop on macOS/Windows cannot run this stack as-is). Any mainstream
  cloud VM works; LiveKit recommends compute-optimized types and fast
  networking for production load.
- **Docker Engine + the Compose plugin** (`docker compose version` works)
  on the VM. Rootless Docker is not assumed; `sudo` for the commands below
  is fine.
- **A domain you own** with DNS (A record; AAAA only if the VM really has a
  public IPv6 address — a wrong AAAA breaks cert issuance and clients)
  pointing at the VM for all three names:
  `app.<DOMAIN>`, `livekit.<DOMAIN>`, `turn.<DOMAIN>`.
  Both the primary and TURN domains must resolve to the VM before Caddy
  starts, or ACME issuance fails (official VM docs, "DNS" section).
- **`envsubst`** on the VM for one render step
  (`sudo apt install gettext-base` on Debian/Ubuntu). If unavailable, edit
  the three placeholders in `livekit.yaml` by hand instead (same result).
- **Firewall / cloud security group** — open exactly:

  | Port | Proto | Service | Public? |
  |---|---|---|---|
  | 80 | tcp | Caddy ACME issuance | yes |
  | 443 | tcp | Caddy: HTTPS app + `wss://` signaling | yes |
  | 443 | udp | Caddy HTTP/3 (optional; harmless if unused) | yes |
  | 7881 | tcp | LiveKit WebRTC-over-TCP fallback (`rtc.tcp_port`; cannot sit behind a TLS proxy) | yes |
  | 3478 | udp | LiveKit embedded TURN/UDP (`turn.udp_port`) | yes |
  | 5349 | tcp | LiveKit embedded TURN/TLS (`turn.tls_port`, direct to LiveKit) | yes |
  | 50000–60000 | udp | LiveKit WebRTC media (`rtc.port_range_*`) | yes |
  | 7880 | tcp | LiveKit signaling/application API | **no** — host-local only, behind Caddy |

  (Official VM firewall list: 443, 80, 7881/tcp, 3478/udp, 50000-60000/udp.
  5349/tcp is added here because this stack terminates TURN/TLS directly in
  LiveKit instead of behind an L4 proxy on 443 — see §7.)

- `curl` on the VM (for checks) and a **second device on a different
  network** (e.g. phone on mobile data vs. laptop on Wi-Fi) for the final
  verification in §5.

## 3. Files

| File | Purpose |
|---|---|
| `Dockerfile` (repo root) | App image: `node:22-alpine`, `npm ci --omit=dev`, copies `server.js` + `public/`, runs as `node`, `EXPOSE 3000`. No build step (client is static + vendored). |
| `.dockerignore` | Lean build context; excludes `tools/`, `test/`, `docs/`, `.git`, and any local `.env`. |
| `deploy/docker-compose.yml` | `app` (build `..`, no host ports, `/health` healthcheck), `livekit` (`livekit/livekit-server:v1.14.0`, host network, `--config /etc/livekit/livekit.yaml`), `caddy` (`caddy:2-alpine`, ports 80/443 (+443/udp), `caddy_data`/`caddy_config` volumes). |
| `deploy/livekit.yaml` | Committed **template** (placeholders only). Rendered on the VM to `livekit.generated.yaml` by `envsubst` (see §4). |
| `deploy/Caddyfile` | Stock Caddy 2 L7 config: `app.${DOMAIN}` → `app:3000`; `livekit.${DOMAIN}` → `host.docker.internal:7880`; `turn.${DOMAIN}` site exists only to provision its certificate (see §7). |
| `deploy/.env.production.example` | Template for `deploy/.env` (DOMAIN, LiveKit key/secret, ACME email). Placeholders only. |
| `deploy/.env`, `deploy/livekit.generated.yaml` | **On the VM only, gitignored, never commit.** |

Why a rendered LiveKit config instead of `${VAR}` in the committed file?
LiveKit treats its YAML values literally (keys are `name: secret` pairs in
the file), so secrets must be substituted before the container starts.
Compose `environment:` interpolation covers the *app* service (it reads
`LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`/`LIVEKIT_URL` from env), and the
`envsubst` render covers *LiveKit* — both rendered from the same
`deploy/.env`, so the pair cannot drift apart if you follow §4.

## 4. Step-by-step

All commands run **on the VM**, from the repo root, unless noted.

1. **DNS first.** Create the three A records (§2) and confirm from anywhere:
   `getent hosts app.<DOMAIN> livekit.<DOMAIN> turn.<DOMAIN>` (or
   `host <name>`) shows the VM's public IP.
2. **Firewall.** Open the ports in §2 (cloud security group *and* host
   firewall, if any). Example with `ufw`:
   `sudo ufw allow 80,443/tcp && sudo ufw allow 443/udp && sudo ufw allow 7881,5349/tcp && sudo ufw allow 3478/udp && sudo ufw allow 50000:60000/udp`
   (adjust to your provider's UI; port 7880 stays closed).
3. **Env file (secrets live here, never in git):**

   ```bash
   cd deploy
   cp .env.production.example .env
   chmod 600 .env
   # edit .env: DOMAIN, ACME_EMAIL, and generate fresh credentials:
   openssl rand -hex 8    # -> LIVEKIT_API_KEY
   openssl rand -hex 32   # -> LIVEKIT_API_SECRET  (>= 32 chars; hex only)
   ```

4. **Render the LiveKit config** (same values, one source of truth):

   ```bash
   set -a; . ./.env; set +a
   envsubst '$DOMAIN $LIVEKIT_API_KEY $LIVEKIT_API_SECRET' \
     < livekit.yaml > livekit.generated.yaml
   chmod 600 livekit.generated.yaml
   grep -n 'CHANGE_ME\|\${' livekit.generated.yaml && echo "PLACEHOLDERS REMAIN - STOP" || echo "render OK"
   ```

   The `grep` must print nothing (`render OK`). If you see `CHANGE_ME`,
   your `.env` still holds template values — fix it before continuing.
   (Manual alternative without `envsubst`: replace the three placeholders
   in a copy named `livekit.generated.yaml`, same `chmod 600`.)
5. **Start Caddy first and let it provision certificates** (chicken-and-egg:
   LiveKit cannot load `turn.cert_file` until Caddy has written it):

   ```bash
   docker compose up -d caddy
   docker compose logs -f caddy   # wait for: certificate obtained successfully
   docker compose exec caddy ls /data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/
   # expect: app.<DOMAIN>  livekit.<DOMAIN>  turn.<DOMAIN>
   ```

   If your issuer directory differs (e.g. ZeroSSL), adjust the
   `cert_file`/`key_file` paths in `livekit.generated.yaml` to the actual
   `turn.<DOMAIN>` files you see, then re-check step 4's grep.
6. **Start the rest:**

   ```bash
   docker compose up -d --build
   docker compose ps      # app + livekit + caddy up; app (healthy) via /health
   ```

   Reboots are safe in any order: `restart: unless-stopped` on all three
   services retries LiveKit until the cert files exist.
7. **Smoke-test from the VM:**

   ```bash
   curl -fsS https://app.<DOMAIN>/health        # {"ok":true} via Caddy
   curl -fsS https://livekit.<DOMAIN>/          # a LiveKit response (not a proxy 502)
   curl -s -o /dev/null -w '%{http_code}\n' https://turn.<DOMAIN>/   # 404 dummy page is expected (cert-only site)
   ```

## 5. Verification checklist (required before calling it "deployed")

Run from real devices — the VM-side checks above cannot prove media works.

- [ ] `https://app.<DOMAIN>/` loads with **no mixed-content errors** and the
      browser offers camera/mic (secure context). A plain-`http://` token
      or signaling URL would break this; the app is served with
      `wss://livekit.<DOMAIN>` from `LIVEKIT_URL`.
- [ ] Creating a room and joining from a **second client on a different
      network** (phone hotspot vs. Wi-Fi/LAN) works both ways — this is the
      test that exercises public-IP/TURN paths (§2 ports) that localhost
      never touches.
- [ ] The in-call **stats panel** shows live per-track bitrate/fps/RTT for
      both participants (see README "Stats panel").
- [ ] **TURN relay evidence (if feasible):** on a network that blocks the
      UDP media range (or in `chrome://webrtc-internals`), the selected
      candidate pair should show a `relay` candidate / `turn` transport
      towards `turn.<DOMAIN>`. Record what you observed; if you cannot
      create such a network, say so rather than claiming TURN is proven.
- [ ] `docker compose logs livekit` shows no repeated cert/external-IP
      errors, and `docker compose ps` stays healthy across a
      `docker compose restart`.

## 6. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Caddy logs never say `certificate obtained successfully` | DNS for one of the three names doesn't resolve to this VM (check A *and* AAAA), or port 80 is blocked. The official VM docs call this out: if certs aren't obtained, the server couldn't be reached from the internet. |
| LiveKit crash-loops on `cert_file` | Started before Caddy issued the `turn.*` cert. Normal on cold start — see §4 step 5 order; it self-heals once the files land in `caddy_data`. If it persists, compare the `cert_file` path in `livekit.generated.yaml` with `docker compose exec caddy ls -R /data/caddy/certificates/` (issuer directory may differ). |
| Clients connect to signaling but media never flows | UDP range blocked: open `50000-60000/udp` and `3478/udp` in *both* the cloud security group and host firewall. `rtc.tcp_port` 7881/tcp is the TCP fallback, not a substitute for the UDP range. |
| External clients see a wrong/unreachable server IP in candidates | `use_external_ip: true` relies on STUN discovery; on hosts where that fails, set `rtc.node_ip: <public IP>` and `use_external_ip: false` in `livekit.generated.yaml` and restart LiveKit. |
| App container can't reach LiveKit API (`502` on join) but browsers can sign in | App→LiveKit calls use the public name; the `extra_hosts: livekit.${DOMAIN}:host-gateway` mapping in `docker-compose.yml` should route them via the host/Caddy. Confirm the mapping survived your `.env`/compose edits. |
| `https://livekit.<DOMAIN>/` works but joins fail on restrictive (corporate) networks | TURN/TLS here is direct-to-LiveKit on **5349/tcp** (§7). Networks that only allow 443 cannot reach it; clients then depend on the UDP/TCP paths. See the L4 upgrade path in §7. |
| Compose refuses to start / empty values | `.env` missing or a required var empty: `${VAR:?...}` interpolation fails fast by design. Re-check `deploy/.env` (§4 step 3) — and never substitute real values into the committed template files. |
| Host-networking errors on macOS/Windows Docker Desktop | Expected: `network_mode: host` is Linux-only. Run this stack on the Linux VM only. |

## 7. Deviations from the official generated pattern (read this)

The official generator (`livekit/generate`, VM docs) emits an **L4** Caddy
(`livekit/caddyl4` image + `caddy.yaml`): one listener on `:443` routes by
TLS SNI — `turn.*` → `localhost:5349`, `livekit.*` → `localhost:7880` — with
Caddy terminating TLS for both names (`turn.external_tls: true` in
`livekit.yaml`, so LiveKit itself needs no cert files), plus a `redis`
service (host network, `redis:7-alpine`) for distributed/multi-node
operation.

This stack deliberately differs in three documented ways:

1. **Stock `caddy:2-alpine` + `Caddyfile` (L7) instead of `livekit/caddyl4`
   (L4).** Reason: standard Caddy cannot route raw TURN/TLS by SNI, and
   keeping the prescribed L7 file served the app and signaling with the
   stock, widely-packaged image. Consequence: TURN/TLS is terminated by
   LiveKit directly on `5349/tcp` using Caddy-provisioned cert files shared
   via the `caddy_data` volume (`turn.cert_file`/`key_file`), so
   `external_tls` stays unset. **Trade-off:** on networks that only permit
   port 443, TURN/TLS on 5349 is unreachable (UDP media and 7881/tcp still
   work where allowed). *Upgrade path to the official L4 shape:* swap the
   `caddy` service to `image: livekit/caddyl4` with
   `command: run --config /etc/caddy.yaml --adapter yaml` and
   `network_mode: host`, add `caddy.yaml` SNI routes (`turn.*` → proxy
   `localhost:5349`; `livekit.*` → proxy `localhost:7880`; `app.*` → proxy
   the app), set `turn.external_tls: true` and remove `cert_file`/`key_file`
   from the rendered config. Do that switch as its own reviewed change with
   a live VM to test it on.
2. **No redis service.** The generator includes redis and the deployment
   docs recommend it for production — for multi-node/distributed setups.
   This is a single-node stack; LiveKit runs standalone without it.
   Adding redis later = one service + a `redis.address` block, no client
   changes.
3. **An `app` service + `app.*` site** (the generator only routes
   LiveKit/TURN/Ingress hosts). The app publishes no host ports; Caddy is
   its only public entry.

Everything else — image pins, `livekit.yaml` keys, host networking,
port list, cert provisioning by Caddy — follows the official pages cited
in §1.

## 8. Security & operations notes

- **Secrets:** real values exist only in `deploy/.env` and
  `livekit.generated.yaml` on the VM (both `chmod 600`, gitignored).
  **Rotate** by generating a new pair, updating `.env`, re-rendering
  (§4 step 4), and recreating the `app` and `livekit` services
  (`docker compose up -d`); previously issued tokens/rooms die with the
  old secret — acceptable for this app's 2 h token TTL. Never paste real
  secrets into git, issues, or chat.
- **Fail-closed app config:** `server.js` refuses to start with a
  non-loopback `LIVEKIT_URL` unless *both* key and secret are set (no
  silent dev-credential fallback) — see `docs/SECURITY.md`. A misconfigured
  `deploy/.env` therefore fails loudly instead of serving with placeholder
  credentials.
- **State & backups:** rooms/PINs/chat are in-memory only (a restart drops
  live rooms — by design, see `docs/SECURITY.md`); there is nothing to
  back up except `caddy_data` (certificates — losing it means Caddy
  re-issues on next start, subject to ACME rate limits after repeated
  fit-and-start cycles) and your `.env`. **Do not lose `.env` casually:**
  regenerating the keypair invalidates tokens in flight.
- **SFU operator media access:** media is DTLS-SRTP encrypted per
  participant↔SFU hop, but the self-hosted SFU terminates it per hop — the
  VM operator can access media/chat in memory. This is inherent to this
  architecture (no E2EE in v0.1.0); see the honest encryption note in
  `README.md` / `docs/SECURITY.md`. TURN relay traffic is likewise visible
  to the TURN operator (here: also this VM).
- **Keep the host patched** (Docker, kernel, `livekit-server:v1.14.0`
  includes security fixes — check the release notes before bumping the
  tag), and keep port **7880 closed** publicly (signaling/API only behind
  Caddy). There is no TURN open relay: embedded TURN requires credentials
  issued over an authenticated signaling connection.
