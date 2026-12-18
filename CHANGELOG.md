# Changelog

Notable changes to Artifact Use are documented here.

## Unreleased

- New artifacts get the floating control. An artifact's first publish now
  defaults to `controls: "dock"`: the page is the whole tab with one floating
  control on it. The bar above the page is chosen per artifact, with
  `controls: "bar"` at publish, "Page controls" in the admin sheet, `PATCH`
  or `artifact_manage set_access`. Artifacts published while `bar` was the
  default keep their bar, through republishes too; the deploy guide has the
  statement that moves them. No migration: the worker names the mode when it
  creates an artifact, and the column's default stays `bar`.
  - The floating control's comments panel opens beside the control, in its
    corner, instead of always at the top right, where it covered a control
    parked there. It is as tall as its contents (up to 560 px) instead of
    78% of the window, resizable by its free edge, and the agent hand-off is
    a compact card: the same as the panel under the bar.
- Shorter tokens and prompts. A creator token is now `au_` and 32 random
  letters and digits (35 characters) instead of a signed copy of its own
  record (about 520). Only its hash is stored; verifying it is the one lookup
  the revocation check already made. Tokens minted before this keep working
  until they expire. Migration `0025_short_tokens.sql`; apply it before
  deploying.
  - "Connect an agent" hands over three lines instead of seven (about 300
    characters, down from about 1,025): where to read, what the token is for,
    the token. What the dropped lines said is in `/llms.txt`.
  - "Hand to your agent" hands over three lines (about 400 characters, down
    from about 1,800) with an `auv_` token of 36 characters instead of 320.
    The prompt points at the artifact's `_au/index.json`, which already lists
    the files and the comment calls the old prompt spelled out. The token
    still covers one artifact, read and comment, for at most a day.
  - The secret scan on publish recognises both new formats.
- Fixed: a `401` whose message was not one line of plain text (a database
  error quoting a statement) could not be written into `WWW-Authenticate` and
  came back as a `500`.
- Dependencies: `vite` 6.4.6 (an advisory on its development server) and
  `semver` patch releases. `npm audit` is clean.
- Dependencies: `cross-spawn`, `react-router`, `hono` and
  `@hono/node-server` are updated past advisories published since the last
  release, and `ws` (used only by the local dev server) is pinned to 8.23.1
  through `overrides`. `npm audit --audit-level=high` passes again.
- Deploy guide: the AuthKit settings are listed by name, and the Sign-up URL
  is to be left empty. The guide used to list `/signup` among the URLs to
  configure; set as the application's Sign-up URL, it makes AuthKit's sign-up
  page and the Worker's `/signup` redirect to each other, so every "Sign up"
  button ends on the "Sign-in kept bouncing" page. If your deployment has it
  set, clear it.
- A bar above the page replaces the floating buttons. Opening an artifact in
  a browser now shows a slim bar (title, when it was published, **Comments**
  with the open count, **Hand to your agent**, a menu; members also see the
  version, who can open the page and **Share**) and runs the page in a frame
  under it. Comments open in a panel that floats over the right of the page,
  and as a sheet on a phone. Nothing of ours is drawn on the artifact, so it
  no longer covers a page's own corner buttons.
  - The page keeps its full width when Comments opens. The panel first
    shipped as a column that narrowed the page, which made dashboards and
    fixed layouts reflow. It leaves the page's scrollbar clear, moves to the
    left side when dragged by its header (remembered per browser), and steps
    aside to a strip on the edge when **Locate** or re-anchoring points at
    something under it; the strip or the Comments button brings it back.
  - The panel is only as tall as it needs to be. Comments start at up to
    560 px (shorter when there are few) instead of the full height of the
    window; drag the bottom edge to resize, double-click it to reset. **Hand
    to your agent** opens as a card the height of its prompt.
  - A reader can hide the bar: **Hide the bar** in its menu shows the page on
    its own with the small dock, and **Show the bar** in the dock's menu
    brings it back. The choice is kept per browser, per artifact. Nothing
    changes for the publisher or for other readers.
  - Readers see **Publish your own artifact**, a link to the site's front
    page, in the panel's footer and in the menu. Members of the publishing
    workspace do not.
  - Links stay the same. The tab's address and title follow the page inside
    the frame, including client-side routes, so reloading or copying the
    link lands where you were. Links that leave the artifact leave the frame.
  - Agents, `curl` and `fetch()` still get the artifact's own HTML from the
    same URL; only a browser tab gets the bar.
  - Ctrl/Cmd+P and the menu's **Print** print the page, not the bar.
  - Members opening an older version see it under the same bar ("v1 of 2,
    not current"). The bar is redrawn whenever the page under it belongs to
    another version, so "Open current" never leaves it describing the old
    one.
  - The old-version notice ("Not the current version · from … · Open
    current") is a strip between the bar and the page. It used to lie over the top of the page, where it
    hid a page's own header (all of it on a phone). A page that is the whole
    tab (`dock`) still carries it.
  - New per-artifact setting `controls`: `bar` (default) or `dock`. Set it
    on `PATCH /api/v1/artifacts/{key}`, at publish time, with
    `artifact_manage set_access`, the CLI `gate` command, or **Page
    controls** in the admin's artifact sheet. Migration
    `0024_controls_mode.sql`.
  - `dock` keeps the page as the whole tab, for full-screen apps and pages
    that must not be framed. The three floating objects (the agent bubble,
    the Share pill, the Comments launcher) are now one dock: it moves away
    from the page's own fixed controls, can be dragged to any corner, and
    tucks to a tab on the edge. It checks its whole footprint for those
    controls, so a small button under a member's wider dock is seen too.
  - A page that refuses to be framed is detected (it reloads the tab onto
    itself) and served unframed with the dock for 30 minutes; set such an
    artifact to `dock`.
  - Needs live artifact HTML: per-artifact hosts or `ARTIFACT_SHARED_ORIGIN`.
    Browsers that do not send `Sec-Fetch-Dest` get the page with the dock.
  - The panel header no longer repeats Share and Admin; Admin is in the menu.
- Link previews of protected artifacts show the artifact again. A link to an
  `email`, `verified_email` or `allowlist` artifact pasted into Slack,
  WhatsApp, iMessage and the like unfurls with the artifact's title, its
  short description and the card drawn from them, and the gate page is
  headed with the title. Since 2026-10-24 all of these said only "Protected
  artifact · Sign in to view this protected artifact", so nobody could tell
  what a link was before opening it.
  - Anyone who has the link can therefore read the title, the description
    and the file type. The files stay behind the gate, the preview does not
    say how the artifact is gated, a protected card is not publicly cached,
    and its image URL leaves out the version id.
  - A description left out at publish is taken from the page's description
    metadata or its first paragraph. Pass `description` when the first
    paragraph should not be readable from the link alone.
- Security: a comment's target could carry any address in its `path`, and
  the widget navigated to it when the comment was clicked, so a commenter
  could store a `javascript:` URL that ran as the artifact's page for whoever
  clicked. The widget now follows only a plain path under the artifact
  (covering targets already stored) and the server stores nothing else.
- Fixed: nobody outside the workspace could comment on a `public` artifact.
  The widget's "Add email & post" and the `401` from `/_au/comments` both
  send the visitor to `POST /_au/gate/email`, which has answered
  `400 gate_not_required` for public artifacts since 2026-09-25, so the
  widget only ever said "Could not verify email." The route gives a public
  artifact's visitor their (unverified) session again.
- Fixed: republishing with the `url_key` a publish returned made a second
  artifact named after the key instead of a new version, or answered
  `version_conflict` ("no published version yet") when `base_version_id` was
  sent with it. Every publish result tells the agent to republish that way.
  It broke on 2026-10-24, when url keys grew from a six-character code to 32
  hex characters and the lookup still expected six. Both shapes resolve now.
- Share from the artifact: members of the publishing workspace get a
  **Share** button on the artifact itself (beside the Comments launcher and
  in the panel header). It opens a share sheet in a small window: copy the
  link, choose who can open it, add or remove people and domains, and create
  or revoke direct links.
  - The sheet lives on the admin origin (`/admin/share?artifact=<id>`) and
    needs the publisher's own session. The artifact page only holds a link
    to it: nothing on an artifact's origin can mint a link, change the gate
    or read who was invited.
  - The dashboard's artifact sheet uses the same panel in place of the
    separate Access, Links, Allowlist and Public URL sections.
- `ARTIFACT_SHARED_ORIGIN = "true"` keeps artifact pages running at their
  existing links on the site origin for deployments without
  `ARTIFACT_HOST_SUFFIX` (no wildcard DNS/TLS, no redirect). Uploaded scripts
  then share an origin with the admin and with other artifacts, so it is
  opt-in by exact name, the host suffix wins when both are set, and the deploy
  check warns on every deploy. Share from the artifact works in both modes.
- Allowlists are validated wherever they are saved. An entry that is not an
  email address or a domain is refused (`400 invalid_allowlist` on
  `PATCH /api/v1/artifacts/{key}`, `invalid_allowlist_entry` in the admin)
  instead of being stored: a stored bad entry made the gate turn away every
  address on the list. Entries are lower-cased and de-duplicated; at most 500.
- Admin: making an artifact with an upstream backend public is refused in
  the admin too (`409 upstream_requires_gate`), as it already was over the
  API; `/admin/agents` loads on a direct visit or refresh; form errors show
  the reason instead of a status code.

- Author display names: comments carry `author_name` (the name the author
  set, else their email's local part; `Guest` for shared-link sessions) and
  `author_role` (`workspace` for the publishing team, shown as a "Team" tag in
  the widget). Agent replies written with a workspace token show the person
  behind the token, or the workspace name when unknown.
  - Viewers set their name from the widget composer ("Commenting as … ·
    Change"); only verified and recipient-link viewers and signed-in members
    can. Publishers set theirs in the admin header or with
    `PATCH /api/v1/me {"display_name"}`.
  - `GET/POST /_au/profile`; names are at most 60 characters, never contain
    `@`, and drop invisible formatting characters. Migration 0020.
- Admin: the artifact sheet stacks Feedback under Access, and its comment
  list shows author names.

- Continue with Google on artifact gates (`GATE_GOOGLE_SIGNIN`, off by
  default): `email`, `verified_email` and `allowlist` gates offer Google sign-in
  through WorkOS (provider `GoogleOAuth`).
  - The gate shows the email form first, then an "or" divider, then the
    Google button.
  - An address Google reports as verified passes the gate like a code (same
    allowlist, rate limit and verified session) and lands on the page; share
    link attribution is kept. Anything else falls back to the code with the
    address prefilled.
  - The browser stays signed in for 30 days, renewed on use, so every other
    gate is one "Continue as" click. "Not you? Sign out" or `/logout` clears
    the sign-in.
  - No workspace is created for the viewer.
- "Continue as" on gates (publishers and Google viewers alike) now needs a
  consent token that only that artifact's gate page, loaded top-level in
  that browser, carries. A script on another artifact could previously
  fake the Referer (`history.pushState`) and the navigation
  (`form.submit()`) and pass a gate with the visitor's email. Gate pages
  show a signed-in address only on top-level loads, never to `fetch()`.
- Viewer-session verification rejects any signed payload carrying a `typ`,
  so gate state and consent tokens can never be replayed as sessions.

- Private feedback: an artifact can be set to `feedback: "private"` (REST
  `PATCH`, MCP and stdio `artifact_manage set_access`, CLI `gate`, and a
  Feedback select in the admin sidesheet). Each viewer then sees only the
  threads they started plus the workspace's replies; the workspace sees
  every thread. The rules are enforced in the comments query, so the widget,
  badge, pins, long-poll and agent API all follow.
  - Replying to, resolving or re-anchoring another viewer's thread answers
    `404`; replaying another viewer's `client_ref` answers `409`.
  - Threads the workspace starts while private are internal.
  - Threads written while private stay private after switching back.
  - Verified and share-link viewers are matched by identity; unverified
    typed emails only within their own session.
  - Comments carry `private`, `/_au/artifact-context` returns `feedback`, and
    the widget shows one notice line. Migration 0019.
- The comments and "Hand to your agent" routes now apply the page's own
  session checks: a revoked or expired share link's session can no longer
  read or post comments, and verified gates refuse unverified sessions there
  too.

- Daily feedback digest: an optional second cron (`0 14 * * *`) emails the
  operator the last 24 hours of reviewer comments across chosen workspaces,
  grouped by artifact with each thread's state, plus threads from the previous
  14 days still waiting for a first reply. Configured with
  `FEEDBACK_DIGEST_TO` and `FEEDBACK_DIGEST_ORGS`; off by default, at most once
  per UTC day, skipped on quiet days.
- Versions carry a change note: every publish path (REST `publish/html`,
  `publish/start`, `publish/upload-session`; MCP `artifact_publish` and
  `artifact_upload_session`; the stdio server, CLI and client-core) accepts
  an optional one-line `change_note` (at most 280 characters after
  whitespace collapses; longer is `400 change_note_too_long` before anything
  is written). It is returned on the versions list, `/_au/versions` and
  publish results, which also carry `next`: how to republish with the
  `url_key`, `base_version_id` and a note. Migration 0018.
- Admin Versions panel: each version leads with its change note (or a file
  summary such as "2 files: 1 added, 1 modified" when it has none) and reads
  the same history as the widget; "Compare with current" and its
  `/admin/artifact/diff` route are removed (the diff API and MCP action
  remain). The widget's publisher-only Versions section shows the note too.
- Upstream proxy: on `allowlist` artifacts every `_api/` request re-checks
  the artifact's current allowlist against the viewer's gate email, so
  password and open share-link sessions, unlisted recipients and workspace
  members, and addresses removed after their session was minted get
  `403 email_not_allowed`; a malformed allowlist denies instead of throwing.
- Gates: "Send code" no longer sends two emails on a double tap. System
  pages submit each form once (the button disables and reads "Sending code…"
  until the page changes, and comes back after a back navigation), and a
  repeat `POST /_au/gate/start` for the same artifact and email within 30
  seconds reuses the code already sent instead of mailing and voiding it;
  it costs no rate-limit quota and answers `resent: false` with
  `retry_after`.
- Prior versions are for the publishing workspace only: `_v/<id>/` answers a
  workspace token or a signed-in member's browser and redirects everyone else
  to the stable URL, so viewers only ever see the current version. Publishers
  get a collapsed Versions line in the comments panel (which version this is,
  how many exist) that expands into the history with each publish's file
  changes and thread counts; `GET /_au/versions?artifact_key=` backs it and
  answers the workspace only.
- Comments: the "Send to agent" action is gone. Every comment already reaches
  the publishing agent, so the widget no longer asks viewers to send anything;
  `status` is `open`, `resolved` or `all` (a legacy `status=sent` reads as
  `open`), the `comment.sent_to_agent` webhook event is retired, and a
  `sent_to_agent` PATCH from an older client is accepted and ignored.
- Share links are the sharing primitive: `recipient`, `password` and `open`
  kinds with expiry, max opens, open counts and revoke; passcode links pass
  the gate via a form, JSON or HTTP Basic; dead links answer 410. Migration 0014.
- Gates: a creator or OAuth token of the owning workspace reads pages and
  assets without a viewer session or a view row; the plain email gate checks
  syntax and MX records; `access_preset` aliases the gate levels; admin views
  are labelled verified, via link or self-reported; the landing page and every
  publish response say that URLs are unlisted.
- Comment loop: signed webhooks with retries for `comment.created`,
  `replied`, `resolved` and `reopened`; long-poll with `wait=<1..25>` and
  `next_since` on both comment endpoints; v3 element context (caption, heading, src,
  viewport) so image-grid comments stop reading as "div"; agent presence in
  `artifact-context` and the widget; `author_kind` and `agent_label`;
  `page_path` normalised with a backfill. Migration 0015.
- Versions: `GET .../versions`, prior versions served at `_v/<id>/` (workspace
  only) with a banner and `X-Artifact-Version`, promote (rollback), per-file diff with a
  bounded line diff, `base_version_id` on every publish path returning
  `409 version_conflict`, and `links {artifact, version, review}` on publish
  results and artifact reads; MCP actions `versions`, `promote`, `diff`.
- Honest analytics: views carry `kind` (human, agent, automation) and
  `source`; public artifacts count one human view per day; the dashboard and
  stats API report people separately from agents. Migration 0017.
- Secret scan on publish: credential-like strings refuse the publish with
  `422 secrets_detected` unless `allow_secrets: true`, in which case they are
  returned as `warnings`.
- MCP tools carry `title` and `readOnlyHint`/`destructiveHint`/`openWorldHint`
  annotations; a CI budget caps the tool schemas at 12 KB.
- CLI: `help`, `--help`, `-h`, `help <command>` and `--version`.
- `GET /.well-known/openai-apps-challenge` serves the OpenAI plugin-directory
  domain-verification token from `OPENAI_APPS_CHALLENGE_TOKEN`.

- Reserved or malformed segments under an artifact URL (`_au/…`, `_iof/…`,
  `cdn-cgi/…`) answer 404 instead of surfacing as `500 internal_error`.
- The stdio MCP server, CLI and client-core no longer send a default
  `gate_level` on republish, so a public artifact stays public; the first
  package-level tests cover it (`npm run test:packages`).
- Upstream backends require a gated artifact: configuration refuses
  `public` + upstream from either direction and the `_api/` proxy returns
  403 as a backstop. The proxy is rate-limited per viewer (120/min) and per
  artifact (1200/min) with `Retry-After`.
- Publish sessions accept optional `file_count` and `package_bytes` for an
  immediate 413 before any upload; a 413 at completion purges the draft's
  files instead of leaving them in R2.
- A six-hourly cron sweeps upload sessions older than 24 hours and deletes
  artifact shells with no versions (`[triggers]` in `wrangler.toml`).
- `/robots.txt` keeps crawlers off operator and machine paths; `/favicon.ico`
  resolves to the artifact icon. Both need routes in explicit-route deploys.
- Link-preview cards resolve any revision to the current card, so cached
  Slack unfurls no longer break after a republish.
- `npm run deploy` and `deploy:prod` refuse to deploy when a configured
  local legal-policy page is missing from `public/legal/`.
- Dependency audit advisories resolved; `npm audit --audit-level=high`
  passes again.

- Add per-artifact upstream backends: `PATCH /api/v1/artifacts/{key}` with
  `upstream`, `artifact_manage` action `set_upstream`, and the reserved
  `_api/` path under an artifact URL that forwards gated viewers' requests to
  the backend with a stored bearer secret and the viewer's gate email.
- Preserve the query string across the artifact gate so URL-addressed state
  survives the email form.

- Agent documentation has one source: `docs/agent-guide.md` is rendered into
  `/llms.txt` and `/llms-full.txt` by `apps/worker/scripts/build-llms.mjs`
  (wrangler `[build]`, `npm run build`, `npm run typecheck`); `docs/MCP.md`,
  `docs/API.md`, the README and the skill link to it instead of repeating it.
  The guide adds the "publish only when asked" promise, an `AGENTS.md`
  snippet, and documents upstream backends, workspaces, `url_key` republish,
  the 90-day token expiry with `token_expired`/`renew_url`, `isError` tool
  results, and the early `413`.
- The agent-initiated device-code connect flow (`/api/v1/connect/*`) is
  deprecated and removed from agent-facing docs; quick connect
  (`/admin/connect`) and OAuth are the two documented paths.
- The repository root is an Agent Plugins 1.0 package (`plugin.json`,
  `mcp.json`) with a Claude Code plugin/marketplace (`.claude-plugin/`) and a
  Codex marketplace (`.agents/plugins/marketplace.json`).
- `artifact-use-cli` (CLI, bin `artifact-use`), `artifact-use-mcp` (stdio MCP server)
  and `artifact-use-core` (shared client) are publishable at 0.2.0
  as unscoped npm packages (renamed from `@artifact-use/*`; npm rejects the bare
  name `artifact-use` as too similar to an unrelated `artifactuse` package) (`files` limited to
  `dist`, READMEs, `prepack` builds); published to npm on 2026-09-25 as
  `artifact-use-core`, `artifact-use-mcp` and `artifact-use-cli` 0.2.0.

## 0.1.0

- Publish single-file and multi-file static artifacts through HTTP, CLI, or MCP.
- Store immutable artifact versions in Cloudflare R2 with metadata in D1.
- Support public, email, verified-email, and allowlist access gates.
- Add targeted comments, replies, resolution, durable retries, and publisher
  administration.
- Add WorkOS/AuthKit publisher authentication and agent connection flows.
- Add public-safe link previews and project showcase artifacts.
