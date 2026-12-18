# Deployment

Artifact Use is designed to deploy to Cloudflare while creator auth is handled
by WorkOS/AuthKit.

## Required Services

- Cloudflare Workers
- Cloudflare D1
- Cloudflare R2
- Cloudflare Browser Rendering for branded Open Graph/X preview images
- Cloudflare Email Sending if you enable `verified_email` gates
- WorkOS/AuthKit for creator and publisher auth
- A monitored abuse mailbox with a primary and backup owner

## Create Cloudflare Resources

```bash
cd apps/worker
npx wrangler d1 create artifact-use
npx wrangler r2 bucket create artifact-use
```

Update `apps/worker/wrangler.toml` with:

- your Cloudflare `account_id`
- your route patterns and zone name
- the D1 `database_id`
- the R2 bucket name
- the `BROWSER` Browser Rendering binding
- the `EMAIL` binding and an allowed `MAIL_FROM` address
- your public `SITE_BASE_URL`
- your public `ABUSE_EMAIL` mailbox
- your operator-owned `ARTIFACT_USE_PRIVACY_URL` and
  `ARTIFACT_USE_TERMS_URL`, if you want public legal links
- your WorkOS/AuthKit issuer, audience, and JWKS URL

Keep these environment-specific values out of the public repo: copy
`apps/worker/.env.deploy.example` to `apps/worker/.env.deploy` (gitignored) as a
single reference, and keep the real, operative `wrangler.prod.toml` /
`wrangler.staging.toml` gitignored alongside it.

The preview renderer uses the native Browser Run binding:

```toml
[browser]
binding = "BROWSER"
```

Generated PNGs are cached in the configured R2 bucket. Without this binding,
artifact and gate pages still render but the social image endpoint returns a
temporary `503` rather than exposing artifact content as a fallback.

Then apply the schema (this applies every migration in
`apps/worker/migrations`, and is the same command after each upgrade):

```bash
npx wrangler d1 migrations apply artifact-use --remote
```

## Worker Secrets

```bash
npx wrangler secret put SESSION_SECRET
npx wrangler secret put WORKOS_CLIENT_ID
npx wrangler secret put WORKOS_API_KEY
```

## Email Sending

`verified_email` gates send codes through Cloudflare's native Worker binding;
there is no separate mail API key. Enable a dedicated sending domain or
subdomain, verify its DNS status, and allow the exact sender in the binding:

```bash
npx wrangler email sending enable updates.example.com
npx wrangler email sending settings updates.example.com
npx wrangler email sending dns get updates.example.com
```

```toml
[[send_email]]
name = "EMAIL"
allowed_sender_addresses = ["artifacts@updates.example.com"]

[vars]
MAIL_FROM = "artifacts@updates.example.com"
MAIL_FROM_NAME = "Artifact Use"
```

Cloudflare permits arbitrary recipients on Workers Paid. New sending accounts
start with conservative daily quotas, so check the Email Sending dashboard and
request a quota increase before opening a high-volume gate. The application's
OTP rate limits still apply when delivery fails.

## WorkOS/AuthKit

Set the AuthKit application's URLs for your deployment:

| Setting                                   | Value                                    |
| ----------------------------------------- | ---------------------------------------- |
| Redirect URI                              | `https://artifacts.example.com/callback` |
| Initiate login URI (`initiateLoginUri`)   | `https://artifacts.example.com/login`    |
| User invitation URL (`userInvitationUrl`) | `https://artifacts.example.com/invite`   |
| App homepage URL (`appHomepageUrl`)       | `https://artifacts.example.com`          |
| Logout URI                                | `https://artifacts.example.com`          |
| Sign-up URL (`signUpUrl`)                 | leave empty                              |

Leave the Sign-up URL empty. The Worker's `/signup` sends visitors to
AuthKit's sign-up page; with a Sign-up URL set, AuthKit sends them straight
back, and every "Sign up" button ends on the "Sign-in kept bouncing" page.
Point the logout URI at the homepage: at `/login`, signing out re-enters
sign-in at once and can loop.

Optional: "Continue with Google" on artifact gates. Viewers sign in with
Google instead of waiting for an email code, and stay signed in across
artifacts for 30 days. It goes through the same WorkOS environment (Google
must be enabled under Authentication) and never creates a workspace for the
viewer. To turn it on:

1. Add this redirect URL in WorkOS:

   ```text
   https://artifacts.example.com/_au/gate/google/callback
   ```

2. Set `GATE_GOOGLE_SIGNIN = "true"`.

Viewers become WorkOS users the first time they sign in this way.

Configure the OAuth/MCP audience to match your Worker route:

```text
https://artifacts.example.com/mcp
```

For MCP clients to authenticate with OAuth, enable both of these in the
AuthKit environment (Dashboard → Applications → Configuration; both are off
by default in new environments):

- **Dynamic Client Registration** — MCP clients that register themselves
  (RFC 7591). Without it, clients fail with "does not support dynamic client
  registration".
- **Client ID Metadata Documents** — clients that identify with a URL-based
  client ID, e.g. Claude Code (`https://claude.ai/oauth/claude-code-client-metadata`).
  Without it, the authorize request dies on the AuthKit error page.

The Worker validates bearer tokens through JWKS for MCP requests. The publisher
web admin also calls the WorkOS API at runtime for organization creation,
membership checks, and team invitations.

For a simple initial deployment, these scopes are enough:

```toml
ARTIFACT_USE_AUTH_SCOPES = "openid profile email offline_access"
ARTIFACT_USE_READ_SCOPES = "openid"
ARTIFACT_USE_WRITE_SCOPES = "openid"
```

For stricter production authorization, switch read/write scopes to dedicated
`artifacts:*` scopes and configure them in WorkOS.

Set `ARTIFACT_USE_SUPER_ADMIN_USER_IDS` to a comma-separated list of WorkOS
`user_...` IDs that may access `/admin/super` and move artifacts between WorkOS
organizations. Ownership moves always set `created_by` to the target WorkOS
user.

## Abuse operations

Set a non-secret Worker variable for the mailbox shown on the homepage and
injected artifact widget:

```toml
ABUSE_EMAIL = "abuse@example.com"
```

Before deploying those links, send an external test message and confirm the
operational handoff. A configured address is not enough by itself: the mailbox
needs named primary and backup owners plus a documented intake, evidence
preservation, suspension, and restore procedure. Your linked legal policies and
formal-notice procedure need human legal review.

## Operator legal policies

Artifact Use does not ship a hosted service operator's privacy policy or terms.
Point the optional variables at policies owned and reviewed by your deployment:

```toml
[vars]
ARTIFACT_USE_PRIVACY_URL = "https://example.com/privacy"
ARTIFACT_USE_TERMS_URL = "https://example.com/terms"
```

When either variable is empty or invalid, its footer link stays hidden and the
corresponding local `/privacy` or `/terms` route returns `404`.

If you point the variables at this worker's own `/legal/<page>` path, put the
pages at `apps/worker/public/legal/<page>.html` (the folder is gitignored, so
keep a copy outside the checkout). `npm run deploy` and `deploy:prod` run
`scripts/check-legal-assets.mjs` first and refuse to deploy when a configured
page is missing, because a deploy from a fresh checkout otherwise ships a 404.

## OpenAI app directory domain verification

Submitting the MCP server to OpenAI's app directory requires proving control
of its domain: the directory issues a token and fetches
`https://<host>/.well-known/openai-apps-challenge`, expecting exactly that
token string as the response body. Put the issued token in the Worker var and
redeploy:

```toml
[vars]
OPENAI_APPS_CHALLENGE_TOKEN = "<token from the OpenAI directory>"
```

The route answers `GET` with the bare token as `text/plain` and is a `404`
while the var is empty. Explicit-route deployments need the
`/.well-known/openai-apps-challenge` route from the example config, and the
path must stay reachable without a browser (see the Browser Integrity Check
skip rule below). Verify before submitting:

```bash
curl -fsS https://artifacts.example.com/.well-known/openai-apps-challenge
```

The token can stay configured after verification; it grants nothing by
itself.

## Selective Browser Integrity Check bypass

Browser Integrity Check can reject legitimate command-line and agent clients with
non-browser user agents. Keep it enabled for the rest of the zone and add one
**zone-level custom skip rule** for only the product paths that must be
machine-readable:

```text
(http.request.uri.path wildcard "/api/v1/*") or
(http.request.uri.path eq "/mcp") or
(http.request.uri.path wildcard "/.well-known/oauth-*") or
(http.request.uri.path eq "/.well-known/openai-apps-challenge") or
(http.request.uri.path eq "/llms.txt") or
(http.request.uri.path eq "/llms-full.txt") or
(http.request.uri.path wildcard "/go/*") or
(http.request.uri.path wildcard "/_au/*") or
(http.request.uri.path eq "/health")
```

Choose the **Skip** action and select only **Browser Integrity Check** (API product
value `bic`). Leave rule logging enabled. Do not skip managed WAF rules, rate-limit
phases, security level, user-agent blocking, or all remaining custom rules. Do not
include `/admin`, `/login`, `/callback`, or other publisher/auth paths.

Cloudflare documents BIC as a product that can be selectively disabled by a custom
skip rule; `bic` is the product identifier in the Ruleset Engine. See
[Browser Integrity Check](https://developers.cloudflare.com/waf/tools/browser-integrity-check/)
and [skip options](https://developers.cloudflare.com/waf/custom-rules/skip/options/).

After the rule is applied, verify from a network outside the Cloudflare dashboard
session:

```bash
curl -fsS https://artifacts.example.com/health
curl -fsS https://artifacts.example.com/llms.txt >/dev/null
python3 -c 'import urllib.request; print(urllib.request.urlopen("https://artifacts.example.com/health").status)'
```

Also read one public artifact with curl, Codex, and Claude. Admin/auth pages should
retain their normal Cloudflare protections, and application auth, gates, CSRF,
moderation, and D1 limits remain in force on skipped product paths.

## Scheduled maintenance

`[triggers] crons` in `wrangler.toml` runs the worker's `scheduled` handler
every six hours. Each run:

- purges upload sessions that never completed (drafts older than 24 hours,
  above the six-hour session ceiling) together with their R2 objects, and
  deletes artifact rows that have no versions and nothing attached;
- retries failed webhook deliveries that are due (the only retry path; the
  first attempt happens at write time);
- emails each creator token's owner once, seven days before the token
  expires;
- marks unapproved device-code connect requests expired;
- backfills missing SHA-256 hashes on older files so version diffs can tell
  changed from unchanged.

### Daily feedback digest (optional)

A second trigger, `0 14 * * *`, emails a daily digest of reviewer feedback.
It is off until two vars are set:

```toml
FEEDBACK_DIGEST_TO = "you@example.com"          # comma-separated recipients
FEEDBACK_DIGEST_ORGS = "org_01...,org_02..."    # workspaces it covers
# FEEDBACK_DIGEST_CRON = "0 14 * * *"           # if you move the trigger
```

The digest lists the last 24 hours of comments from people and from
reviewers' delegated agents, grouped by artifact, with each thread's state
(no reply yet, answered or resolved). It also lists threads from the previous
14 days that still have no reply. Replies by your own agents are counted, not
listed. It is sent at most once per UTC day, skipped when there is nothing to
report, and needs the same `EMAIL` binding as one-time codes.

Keep the trigger when you copy the config. Without it, limit-rejected and
crashed publishes accumulate in storage, failed webhooks are never retried,
and tokens expire without warning.

Explicit-route deployments also need routes for `/robots.txt` and
`/favicon.ico` (both are in the example config).

## Deploy

```bash
npx wrangler deploy
```

The deployed Worker exposes:

```text
https://artifacts.example.com/mcp
https://artifacts.example.com/llms.txt
https://artifacts.example.com/llms-full.txt
https://artifacts.example.com/go/{readable-slug}-{random-code}/
```

OAuth-capable MCP clients should be configured with the MCP URL and will receive
a protected-resource challenge that starts WorkOS/AuthKit login. Non-OAuth
clients can pass a WorkOS bearer token in the `Authorization` header.

## The bar above artifact pages

Apply migration `0024_controls_mode.sql` before deploying a version that has
it: it adds `artifacts.controls_mode`, and the worker reads the column on
every page view.

An artifact set to `bar` opens in a browser tab as a bar and a frame; one set
to `dock` is the whole tab with a floating control on it. The URL is the same
either way. The bar needs artifact HTML to be live, so it applies with
`ARTIFACT_HOST_SUFFIX` or `ARTIFACT_SHARED_ORIGIN = "true"` and not when
neither is set.

New artifacts get `dock`. The column's default is `bar`, and for a while that
was also what a new artifact got, so a deployment that ran those versions has
artifacts carrying `bar` that nobody chose. They keep it. There is no
deployment-wide switch: set one artifact in the admin sheet, by API or with
`artifact_manage set_access`, or from the database with `UPDATE artifacts SET
controls_mode = 'dock' WHERE url_key = '<key>'`. Leaving off the `WHERE`
moves every artifact to the dock, including any that were given the bar on
purpose.

## Artifact browser isolation

Before deploying the security update, apply migrations `0021_artifact_isolation.sql`, `0022_scoped_reviewer_names.sql`,
and `0023_artifact_url_entropy.sql`
and configure `ARTIFACT_HOST_SUFFIX` plus a Worker route `*.<suffix>/*`.
The suffix needs wildcard DNS and a TLS certificate covering `a-<id>.<suffix>`.
For example, `pages.example.com` requires `*.pages.example.com`; a certificate
covering only `*.example.com` does not cover these hosts. Deployment checks
refuse a configuration that has neither the suffix and wildcard route nor the
shared-origin setting below.

Existing `/go/<key>/` links remain stable. Browsers authenticate on
`SITE_BASE_URL`, then redirect to the artifact's own origin. A server-side,
single-use handoff expires after 60 seconds, binds to destination-browser state,
and establishes a `__Host-` viewer cookie. Google callbacks, publisher login, admin, REST and MCP remain on the
trusted origin. Never set a parent-domain cookie for these hosts. All auth cookies use the
`__Host-` prefix; existing browsers must sign in or pass their gate again after rollout.

Interactive HTML, relative assets, upstream requests, comments and localStorage
work within each artifact's origin. Browser storage formerly on the shared
origin is intentionally not copied into untrusted artifact pages. Agent bearer
reads through the original URLs still return original content. Uploaded bytes
served on the trusted origin carry a restrictive sandbox CSP, including when
isolation configuration is missing; deploy only after wildcard DNS/TLS works
to preserve browser interactivity. Verify sign-in, a protected file, comments,
delegation and version history on the isolated origin before rollout.

### Keeping artifacts on the site origin

A deployment that is not ready for wildcard DNS/TLS can leave
`ARTIFACT_HOST_SUFFIX` unset and set `ARTIFACT_SHARED_ORIGIN = "true"`.
Artifact pages then keep running at their `/go/<key>/` links on
`SITE_BASE_URL`, with scripts, relative assets, comments and the Share button,
and no redirect. Only the exact value `"true"` does this; without it, a missing
suffix still serves uploaded pages inert.

This is the pre-isolation behaviour, and it carries the risk isolation removes:
an artifact's scripts run on the same origin as the admin and as every other
artifact. A script in a hostile artifact can act as the signed-in publisher who
opens it (read and change access, mint share links, read comments) and, given
another artifact's link, can read it through a gate that browser has already
passed. Use it only while everyone who can publish is someone you trust, and
plan the move:
set the suffix and route, remove `ARTIFACT_SHARED_ORIGIN`, and deploy. Links
do not change either way. The deploy check prints a warning on every deploy in
this mode and refuses a configuration that sets both.

Everything else in the security update applies in both modes: `__Host-`
cookies (browsers sign in or pass their gate once more after rollout),
current-membership and allowlist checks, Origin checks on browser writes, and
the failed-discovery rate limit.
