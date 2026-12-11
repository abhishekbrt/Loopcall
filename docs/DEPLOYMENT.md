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
| <https://docs.livekit.io/transport/self-hosting/vm/> | Docker Compose + Caddy stack shape (`livekit/generate` emits `caddy.yaml`, `docker-compose.yaml`, `livekit.yaml`, `redis.conf`); all services `network_mode: host`; Caddy provisions certs automatically (Let's Encrypt/ZeroSSL) once DNS points at the VM; firewall list (443 = "primary HTTPS and TURN/TLS", 80, 7881/tcp, 3478/udp, 50000–60000/udp); "certificate obtained successfully" log check; upgrade = change the `livekit/livekit-server:v…` image tag |
| <https://docs.livekit.io/transport/self-hosting/deployment/> | Production `livekit.yaml` keys (`port`, `rtc.tcp_port`, `port_range_start/end`, `use_external_ip`); embedded TURN is the supported path (auth integrated with signaling — only already-signaled clients can use it); TURN/TLS via a Layer-4 load balancer in front of the TURN port; "if not using a load balancer, `turn.tls_port` needs to be set to 443, as that will be the port that's advertised to clients"; host networking recommended for Dockerized LiveKit |
| <https://github.com/livekit/livekit/blob/master/config-sample.yaml> | Exact 1.14.x `turn:` keys: `enabled`, `tls_port` (listen port; default 5349), `udp_port` (default 3478), `domain`, `external_tls` (L4 terminator in front ⇒ LiveKit expects plaintext on `tls_port`), `proxy_protocol` (+ trusted loopback CIDRs), `relay_range_start/end` |
| Pinned binary 1.14.0 (`strings` on `tools/livekit-server`) | The advertised TURN/TLS URL is the literal `turns:%s:443?transport=tcp` — clients are **always** told `turns://<turn-domain>:443`, whatever `tls_port` listens on. This is why TLS must be terminated by an L4 listener on :443 in front of LiveKit (§7) |
| <https://hub.docker.com/r/livekit/livekit-server/tags> + <https://github.com/livekit/livekit/releases/tag/v1.14.0> | `livekit/livekit-server:v1.14.0` exists and matches the binary this repo pins in `scripts/setup-livekit.sh` |
| <https://hub.docker.com/r/livekit/caddyl4/tags> | `livekit/caddyl4` ("Caddy build with Layer4 and YAML") — pinned here as `v2.11.3` |

Architecture (single VM; Caddy and LiveKit both host-networked):

```
                         public internet
  browser ──https://app.DOMAIN──────┐
  browser ──wss://livekit.DOMAIN────┤  Caddy (livekit/caddyl4) L4 :443/tcp
  browser ──turns://turn.DOMAIN:443─┘  routes by TLS SNI, terminates TLS,
                                       proxies plaintext to loopback:
                                         app.*    -> 127.0.0.1:3000 (app)
                                         livekit.*-> 127.0.0.1:7880 (signaling)
                                         turn.*   -> 127.0.0.1:5349 (embedded TURN)
  browser ──direct media──► LiveKit host ports: 50000-60000/udp, 7881/tcp
  browser ──TURN/UDP──────► LiveKit embedded TURN :3478/udp
  browser ──TURN relay────► LiveKit relay ports :30000-32000/udp (pinned)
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
  networking for production load. Nothing else may already own host
  ports 80/443 on the VM (Caddy's L4 listener binds :443 directly).
- **Docker Engine + the Compose plugin** (`docker compose version` works)
  on the VM. Rootless Docker is not assumed; `sudo` for the commands below
  is fine.
- **A domain you own** with DNS (A record; AAAA only if the VM really has a
  public IPv6 address — a wrong AAAA breaks cert issuance and clients)
  pointing at the VM for all three names:
  `app.<DOMAIN>`, `livekit.<DOMAIN>`, `turn.<DOMAIN>`.
  Both the primary and TURN domains must resolve to the VM before Caddy
  provisions certificates, or ACME issuance fails (official VM docs, "DNS").
- **`envsubst`** on the VM for the render steps
  (`sudo apt install gettext-base` on Debian/Ubuntu). If unavailable, edit
  the placeholders in copies of the templates by hand instead (same result).
- **Firewall / cloud security group** — open exactly:

  | Port | Proto | Service | Public? |
  |---|---|---|---|
  | 443 | tcp | Caddy L4: HTTPS app + `wss://` signaling + TURN/TLS (SNI-routed) | yes |
  | 80 | tcp | ACME issuance (official list; this config exercises TLS-ALPN-01 on 443, 80 is kept open per official guidance) | yes |
  | 7881 | tcp | LiveKit WebRTC-over-TCP fallback (`rtc.tcp_port`; cannot sit behind a TLS proxy) | yes |
  | 3478 | udp | LiveKit embedded TURN/UDP (`turn.udp_port`) | yes |
  | 50000–60000 | udp | LiveKit WebRTC media (`rtc.port_range_*`) | yes |
  | 30000–32000 | udp | LiveKit TURN relay allocations (`turn.relay_range_*`, pinned in `livekit.yaml`; 1.14's unpinned default is 30000–40000 — whatever range is configured must match this firewall row) | yes |
  | 7880, 5349 | tcp | LiveKit signaling, TURN listen port | **no** — host/loopback only, behind Caddy |
  | 3000 | tcp | LoopCall app | **no** — loopback publish only (`127.0.0.1:3000`) for Caddy |

  (Official VM firewall list: 443 "primary HTTPS and TURN/TLS", 80, 7881/tcp,
  3478/udp, 50000–60000/udp. The relay-range row is added because relayed
  TURN media needs inbound UDP to the allocation ports; there is no
  HTTP/3 listener in this config, so no 443/udp.)

- `curl` and `openssl` on the VM (for checks) and a **second device on a
  different network** (e.g. phone on mobile data vs. laptop on Wi-Fi) for
  the final verification in §5.

## 3. Files

| File | Purpose |
|---|---|
| `Dockerfile` (repo root) | App image: `node:22-alpine`, `npm ci --omit=dev`, copies `server.js` + `public/`, generates `public/vendor/` in-image (`node scripts/prepare-vendor.mjs`), runs as `node`, `EXPOSE 3000`. No bundler (client is static; the LiveKit bundle is generated from the dependency, not committed). |
| `.dockerignore` | Lean build context; excludes `tools/`, `test/`, `docs/`, `.git`, and any local env files. |
| `deploy/docker-compose.yml` | `app` (build `..`, `/health` healthcheck, loopback-only `127.0.0.1:3000` publish), `livekit` (`livekit/livekit-server:v1.14.0`, host network, `--config /etc/livekit/livekit.yaml`), `caddy` (`livekit/caddyl4:v2.11.3`, host network, `run --config /etc/caddy.yaml --adapter yaml`, `caddy_data` volume). No `ports:` on host-networked services (ignored there). |
| `deploy/livekit.yaml` | Committed **template** (placeholders only). Rendered on the VM to `livekit.generated.yaml` by `envsubst` (see §4). |
| `deploy/caddy.yaml` | Committed **template** for the Layer-4 Caddy config (SNI routes + `automate` cert list). Rendered to `caddy.generated.yaml` by `envsubst`. (Stock Caddy has no L4/`Caddyfile` syntax for this — YAML is the caddyl4-native form, as in the official generator.) |
| `deploy/.env.production.example` | Template for `deploy/.env.production` (DOMAIN, LiveKit key/secret). Placeholders only. |
| `deploy/check-env.sh` | Placeholder guard: fails (nonzero, listing `file:line` offenders, never printing secret values) if any `CHANGE_ME`/`${...}` placeholder remains in `.env.production`, `livekit.generated.yaml`, or `caddy.generated.yaml`, or required values are missing/short. Run it before every `up`. |
| `deploy/.env.production`, `deploy/livekit.generated.yaml`, `deploy/caddy.generated.yaml` | **On the VM only, gitignored, never commit.** |

Why rendered configs instead of `${VAR}` inside the committed files?
LiveKit treats its YAML values literally (keys are `name: secret` pairs in
the file) and Caddy's YAML needs concrete SNI names, so values are
substituted before the containers start. Compose env interpolation covers
the *app* service (it reads `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`/
`LIVEKIT_URL` from `--env-file`), and the two `envsubst` renders cover
*LiveKit* and *Caddy* — all from the same `deploy/.env.production`, so the
values cannot drift apart if you follow §4. `check-env.sh` then proves no
template placeholder survived on either side (compose's `${VAR:?}` alone
only catches *empty* values, not an unedited `CHANGE_ME…` pair).

## 4. Step-by-step

**All commands in this section run from the repository root** (the checkout
root containing `deploy/`, `Dockerfile`, `server.js`). Paths below are
relative to that root — do not `cd` anywhere; every compose command uses
the explicit form
`docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production …`
so the project file and env file are unambiguous.

1. **DNS first.** Create the three A records (§2) and confirm from anywhere:
   `getent hosts app.<DOMAIN> livekit.<DOMAIN> turn.<DOMAIN>` (or
   `host <name>`) shows the VM's public IP.
2. **Firewall.** Open the ports in §2 (cloud security group *and* host
   firewall, if any). Example with `ufw`:
   `sudo ufw allow 80,443/tcp && sudo ufw allow 7881/tcp && sudo ufw allow 3478/udp && sudo ufw allow 50000:60000/udp && sudo ufw allow 30000:32000/udp`
   (adjust to your provider's UI; 7880/5349/3000 stay closed to the internet).
3. **Env file (secrets live here, never in git):**

   ```bash
   cp deploy/.env.production.example deploy/.env.production
   chmod 600 deploy/.env.production
   # edit deploy/.env.production: DOMAIN, and generate fresh credentials:
   openssl rand -hex 8    # -> LIVEKIT_API_KEY
   openssl rand -hex 32   # -> LIVEKIT_API_SECRET  (>= 32 chars; hex only)
   deploy/check-env.sh    # expected to FAIL here (CHANGE_ME in .env.production,
                          # rendered configs not created yet) — that is the guard working
   ```
4. **Render the two configs** (same env file, one source of truth):

   ```bash
   set -a; . deploy/.env.production; set +a
   envsubst '$DOMAIN $LIVEKIT_API_KEY $LIVEKIT_API_SECRET' \
     < deploy/livekit.yaml > deploy/livekit.generated.yaml
   envsubst '$DOMAIN' \
     < deploy/caddy.yaml > deploy/caddy.generated.yaml
   chmod 600 deploy/livekit.generated.yaml deploy/caddy.generated.yaml
   deploy/check-env.sh    # MUST print OK now — covers .env.production AND both
                          # rendered files; do not proceed on failure
   ```

   (Manual alternative without `envsubst`: replace the placeholders in copies
   named `deploy/livekit.generated.yaml` / `deploy/caddy.generated.yaml`,
   same `chmod 600`, then let `check-env.sh` verify.)
5. **Start the stack.** Startup order is *not* a footgun in this design —
   there is no cert chicken-and-egg: LiveKit loads no certificate files
   (`external_tls`), so it starts immediately; Caddy provisions the three
   certificates asynchronously once DNS + :443 are reachable, and only
   client TLS (HTTPS/wss/TURN-TLS handshakes) waits on that. Compose
   `depends_on` (`app → livekit`, `caddy → app + livekit`) just fixes
   container start order within the one `up`:

   ```bash
   docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production up -d --build
   docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production ps
   docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production logs -f caddy
   # wait for three "certificate obtained successfully" lines (app/livekit/turn names)
   ```

6. **Smoke-test from the VM:**

   ```bash
   curl -fsS https://app.<DOMAIN>/health
   # {"ok":true} — exercises Caddy L4 app.* route -> 127.0.0.1:3000
   curl -s -o /dev/null -w '%{http_code}\n' https://livekit.<DOMAIN>/
   # any LiveKit HTTP response (not a proxy 502) — livekit.* route -> :7880
   echo | openssl s_client -connect turn.<DOMAIN>:443 -servername turn.<DOMAIN> 2>/dev/null \
     | grep -E 'subject=|Verify return code'
   # valid cert for turn.<DOMAIN> — TURN is not HTTP, so no HTTP body follows;
   # the TLS handshake + correct cert is the expected result here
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
- [ ] **TURN evidence, explicitly recorded** (this is the part a localhost
      test cannot show):
      - the TURN URLs the client was actually given — e.g. in
        `chrome://webrtc-internals` or client logs, expect
        `turns://turn.<DOMAIN>:443?transport=tcp` and
        `turn:<DOMAIN>:3478?transport=udp` (LiveKit advertises TURN/TLS on
        :443 by construction — see §1/§7; if you instead observe a :5349
        URL, something is wrong with this deploy);
      - on a network that blocks the UDP media range (or in
        `chrome://webrtc-internals`), the selected candidate pair should
        show a `relay` candidate / `turn` transport, with relay ports
        inside the pinned 30000–32000 range;
      - record what you observed. If you cannot create such a network, say
        so rather than claiming TURN is proven.
- [ ] `docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production logs livekit`
      shows no repeated TURN/external-IP errors, and
      `docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production ps`
      stays healthy across a restart.

## 6. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Caddy logs never say `certificate obtained successfully` | DNS for one of the three names doesn't resolve to this VM (check A *and* AAAA), or :443 is blocked. The official VM docs call this out: if certs aren't obtained, the server couldn't be reached from the internet. Also confirm all three names are in the `automate` list of the *rendered* `deploy/caddy.generated.yaml` and re-run `deploy/check-env.sh`. |
| TURN/TLS allocations fail (on any network) | TURN/TLS is advertised as `turns://turn.<DOMAIN>:443` — it only ever works if Caddy's L4 `turn.*` route terminates TLS on :443 and forwards to LiveKit's internal :5349 listener. Check, in order: rendered `livekit.generated.yaml` has `turn.external_tls: true` and `tls_port: 5349` (and no `cert_file`); rendered `caddy.generated.yaml` dials `127.0.0.1:5349` for the `turn.*` SNI with `proxy_protocol: v2` matching `turn.proxy_protocol: true`; `docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production logs livekit caddy` for TURN errors. Do **not** try to fix this by opening 5349 publicly — no client is ever told to use :5349. (An earlier revision of this stack made exactly that mistake: stock-Caddy HTTP site + direct :5349. TURN/TLS failed everywhere, not just behind strict firewalls.) |
| Relay candidates fail while host/srflx work | The TURN relay range is blocked: the UDP range in the firewall must match `turn.relay_range_start/end` in the rendered LiveKit config (pinned 30000–32000 here; unpinned 1.14 defaults to 30000–40000). Open both ends in the cloud security group *and* host firewall. |
| Clients connect to signaling but media never flows | UDP media range blocked: open `50000-60000/udp` (and `3478/udp` for TURN/UDP) in *both* the cloud security group and host firewall. `rtc.tcp_port` 7881/tcp is the TCP fallback, not a substitute for the UDP range. |
| External clients see a wrong/unreachable server IP in candidates | `use_external_ip: true` relies on STUN discovery; on hosts where that fails, set `rtc.node_ip: <public IP>` and `use_external_ip: false` in `deploy/livekit.generated.yaml` and restart LiveKit (`docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production up -d livekit`). |
| Firefox specifically fails TURN while Chrome works | PROXY-protocol pairing: without it, TURN reports Caddy's loopback address as the reflexive address, which Firefox rejects. Verify `proxy_protocol: v2` on the Caddy turn route *and* `turn.proxy_protocol: true` in LiveKit — they must be set together or neither. |
| App container can't reach LiveKit API (`502` on join) but browsers can sign in | App→LiveKit calls use the public name; the `extra_hosts: livekit.${DOMAIN}:host-gateway` mapping in `docker-compose.yml` should route them via the host/Caddy. Confirm the mapping survived your `.env.production`/compose edits. |
| `check-env.sh` fails / compose refuses to start | Re-run `deploy/check-env.sh` and fix every listed `file:line` (it covers `.env.production` as well as both rendered configs). Compose `${VAR:?}` errors likewise name the missing variable. Never substitute real values into the committed template files to silence it. |
| Host-networking errors on macOS/Windows Docker Desktop | Expected: `network_mode: host` is Linux-only. Run this stack on the Linux VM only. |

## 7. The official Layer-4 pattern (implemented) and remaining deltas

This stack now implements the official generated shape directly (this
section previously described it as a future "upgrade path" while shipping
a stock-Caddy design whose TURN/TLS could not work — see the §6 TURN row):

- `livekit/caddyl4` with YAML config owns host `:443`; a single Layer-4
  server routes by TLS SNI and terminates TLS for each name:
  `turn.* → 127.0.0.1:5349`, `livekit.* → 127.0.0.1:7880`, plus the added
  `app.* → 127.0.0.1:3000` route (the generator has no app service).
- LiveKit embedded TURN runs with `external_tls: true`: it listens
  plaintext on its internal `tls_port` (5349, loopback-reached only) and
  advertises `turns://turn.<DOMAIN>:443` to clients (binary-verified
  literal, §1). No `cert_file`/`key_file`, no cert sharing into the
  LiveKit container — certificate renewal is entirely Caddy's problem and
  a renewed cert needs no LiveKit restart. (The previous design shared
  Caddy's cert files into LiveKit, which additionally went stale because
  LiveKit loads them once at startup.)
- `proxy_protocol: v2` on the Caddy turn route paired with
  `turn.proxy_protocol: true`, per the 1.14 `config-sample.yaml` guidance
  for L4 terminators (real client address instead of loopback in TURN's
  reflexive address).

Remaining deliberate deltas from raw generator output:

1. **No redis service.** The generator includes redis and the deployment
   docs recommend it for production — for multi-node/distributed setups.
   This is a single-node stack; LiveKit runs standalone without it.
   Adding redis later = one service + a `redis.address` block, no client
   changes.
2. **Templates + `envsubst` renders** (`deploy/livekit.yaml`,
   `deploy/caddy.yaml` → `*.generated.yaml`) instead of generator output
   written once. Same keys/values; rendering keeps the committed files
   secret-free and lets `check-env.sh` guard the result.
3. **App published on loopback only** (`127.0.0.1:3000:3000`): host-net
   Caddy dials `127.0.0.1:3000`, so the app needs no public port.
4. **No HTTP app on :80 / no HTTP/3**: like the generated `caddy.yaml`,
   this config has only the `:443` L4 listener; issuance/renewal uses
   TLS-ALPN-01 on :443. Port 80 stays in the firewall table per the
   official list.

## 8. Security & operations notes

- **Secrets:** real values exist only in `deploy/.env.production` and
  `deploy/livekit.generated.yaml` on the VM (both `chmod 600`, gitignored;
  `deploy/caddy.generated.yaml` holds only the public domain).
  `deploy/check-env.sh` is the pre-`up` guard for all three files.
  **Rotate** by generating a new pair, updating `.env.production`,
  re-rendering (§4), re-running `check-env.sh`, and recreating the `app`
  and `livekit` services; previously issued tokens/rooms die with the old
  secret — acceptable for this app's 2 h token TTL. Never paste real
  secrets into git, issues, or chat.
- **Fail-closed app config:** `server.js` refuses to start with a
  non-loopback `LIVEKIT_URL` unless *both* key and secret are set (no
  silent dev-credential fallback) — see `docs/SECURITY.md`. Combined with
  `check-env.sh`, an unedited template env file fails loudly at two
  independent gates instead of serving with placeholder credentials.
- **State & backups:** rooms/PINs/chat are in-memory only (a restart drops
  live rooms — by design, see `docs/SECURITY.md`); there is nothing to
  back up except `caddy_data` (certificates — losing it means Caddy
  re-issues on next start, subject to ACME rate limits after repeated
  fit-and-start cycles) and your `.env.production`. **Do not lose it
  casually:** regenerating the keypair invalidates tokens in flight.
- **SFU operator media access:** media is DTLS-SRTP encrypted per
  participant↔SFU hop, but the self-hosted SFU terminates it per hop — the
  VM operator can access media/chat in memory. This is inherent to this
  architecture (no E2EE in v0.1.0); see the honest encryption note in
  `README.md` / `docs/SECURITY.md`. TURN relay traffic is likewise visible
  to the TURN operator (here: also this VM).
- **Client-IP visibility behind Caddy:** the app sees Caddy (loopback /
  host gateway) as its TCP peer, so its per-IP token rate limits
  effectively aggregate across clients rather than being strictly
  per-client. (Media/signaling peer IPs at LiveKit are unaffected — TURN
  uses PROXY protocol, §7.) Tightening this needs proxy-protocol/XFF
  handling in `server.js`, out of scope for the deploy stack.
- **Keep the host patched** (Docker, kernel, `livekit-server:v1.14.0`
  includes security fixes — check the release notes before bumping the
  tag), and keep ports **7880 and 5349 closed** publicly (signaling and
  the internal TURN listen port live behind Caddy). There is no TURN open
  relay: embedded TURN requires credentials issued over an authenticated
  signaling connection.
