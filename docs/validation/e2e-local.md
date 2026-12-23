# Local end-to-end test — real Slack + GitHub

How to exercise the whole platform on a laptop against a **real** Slack workspace and a **real**
GitHub App, with no cloud hosting. Two stages:

- **Stage A — smoke (no accounts):** boot all services on local infra and push a self-signed
  synthetic GitHub webhook through the pipeline. Proves the wiring. (Run and passed 2026-12-23.)
- **Stage B — real E2E (this doc):** a real pull request produces a real threaded Slack message,
  and Slack buttons act on GitHub.

The services run under **Node 22** (project standard; the compiled entrypoints do not run on newer
Node — see the `pg` ESM note in the store). CI never boots a service, so this is the only check
that the apps actually start and serve traffic.

## Architecture of the local run

Slack and GitHub reach the laptop through one cloudflared quick tunnel. A tiny path-routing proxy
(`:8088`) sits behind the tunnel and forwards to the two HTTP services, so there is **one public
URL** for everything:

| Public path | → local service | Used by |
| --- | --- | --- |
| `/github/webhook`, `/slack/events`, `/slack/commands`, `/slack/interactions` | gateway `:8080` | GitHub + Slack event/command/interactivity delivery |
| everything else (`/slack/install`, `/slack/oauth/callback`, `/github/setup/callback`, `/github/connect`, `/github/connect/callback`, `/admin/*`) | admin-api `:8081` | install, OAuth/identity linking, admin |

Workers (`worker-notify`, `worker-actions`) consume SQS and serve ops on `:9091` / `:9092`.

Throughout, `REQUEST_URL_BASE` means the current cloudflared host, e.g.
`something-random.trycloudflare.com` (no scheme). The live URL for a session is printed by the
launcher and saved to the scratchpad `tunnel-url.txt`. **A quick tunnel's URL changes every restart**
— if you restart cloudflared, update the Slack app's four URLs, the GitHub App's webhook/callback/
setup URLs, and `PUBLIC_BASE_URL` in `.env`.

## Prerequisites

- Local infra up: `make dev` (Postgres, Redis, LocalStack). Note the Docker Postgres is published
  on **5433** for this run because a native Postgres shadows `localhost:5432`.
- `make build` (services run from `dist/`).
- `cloudflared` installed (`brew install cloudflared`).
- Node 22 available (an isolated download is fine; nvm/system install not required).
- A Slack workspace where you can install apps, and a GitHub repo you can add an App to.

## Step 1 — create the Slack app

1. <https://api.slack.com/apps> → **Create New App** → **From a manifest** → pick your workspace.
2. Paste [manifests/slack-app.dev.json](../../manifests/slack-app.dev.json), replacing every
   `REQUEST_URL_BASE` with your tunnel host. This sets the slash command, OAuth redirect, event and
   interactivity Request URLs.
3. **Features → Event Subscriptions → App Unfurl Domains:** add `github.com` (the manifest schema
   cannot express this; phase-5 unfurls need it).
4. **Basic Information → App Credentials:** copy **Signing Secret**, **Client ID**, **Client
   Secret** into `.env` (`SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`).
5. Do **not** click "Install to Workspace" here — the platform's own install flow (Step 4) does it,
   so the tenant row and bot token are created in the vault.

## Step 2 — create the GitHub App

1. GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App** (use the values in
   [manifests/github-app.dev.yml](../../manifests/github-app.dev.yml)).
2. Set, replacing `REQUEST_URL_BASE`:
   - **Webhook URL** `https://REQUEST_URL_BASE/github/webhook`, and a **Webhook secret** you choose
     → `GITHUB_WEBHOOK_SECRET`.
   - **Callback URL** (user authorization) `https://REQUEST_URL_BASE/github/connect/callback`.
   - **Setup URL** (post-install) `https://REQUEST_URL_BASE/github/setup/callback`;
     leave "Request user authorization (OAuth) during installation" **off**.
   - Permissions and subscribed events per the manifest.
3. Create the app, then:
   - **Generate a private key**; save the downloaded `.pem` to
     `gh-app-private-key.pem` at the repo root (gitignored). The launcher injects it.
   - Copy **App ID** → `GITHUB_APP_ID`; the app's URL **slug** → `GITHUB_APP_SLUG`;
     **Client ID** → `GITHUB_OAUTH_CLIENT_ID`; generate a **client secret** →
     `GITHUB_OAUTH_CLIENT_SECRET`.
4. **Install** the App on the GitHub repo/org you will test with (one repo is enough).

## Step 3 — start everything

```bash
# tunnel (keep running); prints the https URL:
cloudflared tunnel --url http://localhost:8088

# in another shell, with .env filled in:
<node22> <scratchpad>/dev-run.mjs     # starts proxy :8088 + all 4 services; Ctrl-C stops
```

Verify the tunnel reaches the app:

```bash
curl -s https://REQUEST_URL_BASE/healthz        # admin-api liveness -> {"status":"ok"...}
curl -s https://REQUEST_URL_BASE/readyz          # {"ok":true,"checks":{"postgres":true}}
```

When you save the Slack **Event Subscriptions** Request URL, Slack sends a `url_verification`
challenge — it should show **Verified**. The GitHub App sends a `ping` on creation; the gateway
answers 200.

## Step 4 — install and link

1. In a browser open `https://REQUEST_URL_BASE/slack/install` → approve → Slack OAuth callback
   creates the tenant and stores the bot token in the vault.
2. The flow hands off to the GitHub App install / setup callback; finish linking your GitHub
   identity via `/github/connect` so actions run as you.

## Step 5 — the walk-through (maps to each phase's "done when")

| # | Do this | Expect | Phase |
| --- | --- | --- | --- |
| 1 | In a channel: `/github subscribe owner/repo` | confirmation; subscription stored | 3 |
| 2 | Open a pull request on that repo | one threaded Slack message in the channel | 3 |
| 3 | Request review / approve / merge the PR | the **same** message updates (state, checks) in-thread | 3 |
| 4 | Click **Approve** / **Comment** / **Merge** / **Re-run** in Slack | the action runs on GitHub **as the linked you**; an unlinked/unauthorized user is refused and the attempt is audited | 4 |
| 5 | Paste a PR/issue link into the channel | Slack unfurls it with a rich preview | 5 |
| 6 | Trigger a gated deployment (deployment protection rule) | Slack prompts for approval; the deploy waits; approving records who approved (separation of duties enforced) | 5 |

## Step 6 — operate checks (phase 7)

```bash
curl -s https://REQUEST_URL_BASE/metrics | head          # Prometheus text
# admin audit (needs the tenant id from the install + ADMIN_API_TOKEN):
curl -s -H "authorization: Bearer $ADMIN_API_TOKEN" \
  "https://REQUEST_URL_BASE/admin/audit/verify?tenant_id=<TENANT>"   # {"ok":true,...}
open "https://REQUEST_URL_BASE/admin/dashboard"           # read-only dashboard
```

## Teardown

- Ctrl-C the launcher and the tunnel.
- `make down` stops infra (removes volumes). Delete `.env` and `gh-app-private-key.pem` if you want
  the secrets gone; both are gitignored regardless.
- The Slack app and GitHub App can stay for the next session; just refresh their URLs if the tunnel
  host changed.

## Notes / gotchas

- **Node 22 only** for running the apps.
- **Postgres on 5433** for this run (native-PG-on-5432 shadowing). Restore Docker PG to 5432 after
  (`docker compose up -d postgres`) if other tools expect it there.
- Quick-tunnel URL is ephemeral; a stable URL needs a named Cloudflare tunnel (account + domain).
- Private channels still need a manual `/invite` of the bot (public channels self-join via
  `channels:join` / `chat:write.public`).
