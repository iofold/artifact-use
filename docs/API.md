# REST API

All creator/admin endpoints require a bearer token — either a WorkOS
OAuth/AuthKit access token or an `au_...` creator token minted from the
admin's Connect page (`/admin/connect`):

```http
Authorization: Bearer <token>
```

Creator tokens expire 90 days after minting by default. An expired token
receives `401` with `error.code` `token_expired` and `error.renew_url` pointing
at `/admin/connect` (a revoked token gets `token_revoked` with the same
`renew_url`); mint a new token there and retry. Every error body has the shape
`{"error": {"code": "...", "message": "..."}}`.

How agents should behave on top of this API (when to publish, the comment
loop, quality checks) is documented once in [docs/agent-guide.md](agent-guide.md),
served as `/llms.txt` and `/llms-full.txt`.

The hosted API defaults to:

```text
https://artifacts.iofold.com
```

## OAuth Metadata

```http
GET /.well-known/oauth-protected-resource
GET /.well-known/oauth-authorization-server
```

The OAuth protected resource is the hosted MCP endpoint:

```text
https://artifacts.iofold.com/mcp
```

## MCP

```http
POST /mcp
```

`POST /mcp` requires creator auth; `GET /mcp` returns `405` (Streamable HTTP without an SSE stream). Unauthenticated requests return `401` with a `WWW-Authenticate: Bearer resource_metadata="..."` challenge so OAuth-capable MCP clients can discover WorkOS/AuthKit and prompt sign-in before tool discovery. Tool failures are returned as results with `isError: true` and `structuredContent.error = {code, message, status}`, using the same error codes as this API. See [docs/MCP.md](MCP.md) for installation.

Tools:

- `artifact_publish`
- `artifact_upload_session`
- `artifact_manage`
- `artifact_comments`

`artifact_publish` accepts either `html` for a single-file artifact or `files` for small HTTP MCP multi-file artifacts. Each inline file can contain `content` or `content_base64` and is limited to 2 MiB over hosted MCP. Like the publish endpoints below, `artifact` accepts a new slug or an existing artifact's `url_key`.

`artifact_upload_session` creates a draft version and returns a 6-hour bearer `upload_token`, `upload_base`, and `complete_url`. Use it when an agent has filesystem and shell/curl access so bytes move directly over HTTP instead of through MCP/model context.

`artifact_manage` also covers the artifact lifecycle: `move` relocates an artifact into another workspace the credential's user belongs to (`POST /api/v1/artifacts/{ref}/move` with `{"workspace": "<org id or slug>"}`; public URL and creator unchanged), and `delete` permanently removes an artifact and all its data (`DELETE /api/v1/artifacts/{ref}`; MCP requires `confirm: true`).

## Publish HTML

```http
POST /api/v1/publish/html
{
  "artifact": "claims-demo",
  "title": "Claims Demo",
  "description": "A review-ready claims workflow and evidence summary.",
  "gate_level": "email",
  "html": "<!doctype html>..."
}
```

The response includes `artifact.url_key` and `url`. Stable links use `/go/{readable-slug}-{128-bit-random-code}/`; existing six-character-code links remain valid. Browsers redirect to the artifact's isolated host. `artifact` is either a lower-case slug (a new artifact, or the same slug published earlier in this workspace) or an existing artifact's `url_key`; both republish the existing artifact in place, so passing a `url_key` never creates a duplicate. `gate_level` defaults to `email` on the first publish and is left unchanged on republish when omitted. Link previews show the title and `description` to anyone who has the link, for protected artifacts too. When `description` is omitted for HTML, Artifact Use derives up to 200 characters from authored description metadata or the first paragraph.

## Publish Folder

Start:

```http
POST /api/v1/publish/start
{
  "artifact": "claims-demo",
  "title": "Claims Demo",
  "description": "A review-ready claims workflow and evidence summary.",
  "gate_level": "email",
  "entrypoint": "index.html",
  "file_count": 12,
  "package_bytes": 4194304
}
```

`file_count` and `package_bytes` are optional declarations of what is about to be uploaded. When either exceeds the service limit the request fails immediately with `413` (`too_many_files` or `package_too_large`) and no draft is created; the response otherwise includes `limits` (`package_bytes`, `file_bytes`, `file_count`) for the client to check against. `upload-session` accepts the same two fields.

For direct upload without reusing the creator OAuth token for every file, create a short-lived upload session:

```http
POST /api/v1/publish/upload-session
{
  "artifact": "claims-demo",
  "title": "Claims Demo",
  "description": "A review-ready claims workflow and evidence summary.",
  "gate_level": "email",
  "entrypoint": "index.html",
  "ttl_seconds": 21600
}
```

The response includes `upload_token`, `upload_base`, and `complete_url`. The token is scoped to that draft version and expires after at most 6 hours.

Upload each file:

```http
PUT /api/v1/publish/{version_id}/files/index.html
Authorization: Bearer <creator-token-or-upload-token>
Content-Length: 1234
Content-Type: text/html; charset=utf-8
X-Artifact-Sha256: ...
```

Complete:

```http
POST /api/v1/publish/{version_id}/complete
Authorization: Bearer <creator-token-or-upload-token>
{
  "entrypoint": "index.html",
  "files": [
    {
      "path": "index.html",
      "content_type": "text/html; charset=utf-8",
      "size": 1234,
      "sha256": "..."
    }
  ]
}
```

Secret scan. `POST /api/v1/publish/html` scans the HTML and the completion step scans every uploaded text-like file (html, js, css, json, txt, md, svg, xml, csv; up to 2 MiB each, 200 files, 20 findings). If credential-like strings are found the publish is refused with `422 {"error":{"code":"secrets_detected","message":…,"findings":[{"path","kind","line","preview"}]}}` and the draft stays writable; send `allow_secrets: true` to publish anyway, in which case the response carries `warnings` with the same findings. Every successful publish response also carries `note`, a reminder that the URL is unlisted but reachable by anyone who has it and passes the gate.

`publish/html`, `publish/start` and `publish/upload-session` accept `base_version_id` and `change_note` (see [Versions](#versions)); every successful publish response carries `change_note` and `next`, a one-line reminder to republish with the `url_key`, this `version_id` as `base_version_id`, and a `change_note`.

## Viewer Comments

The injected comments popup uses the viewer session cookie from the artifact
gate.

```http
GET /_au/comments?artifact_key={url_key}&status=open|resolved|all&since=<unix>&wait=<1..25>&page_path=<path>&limit=<n>
POST /_au/comments
PATCH /_au/comments
```

`GET` returns `{comments, count, has_more, next_since}`. Each comment carries
`parent_comment_id` (replies), `resolved` / `resolved_at` / `resolved_by`,
`author_kind` (`human` or `agent`), `agent_label`, `author_name`,
`author_role`, `author_verified`, and `target` (parsed) next to `target_json`.

`author_name` is the name the author set, else the local part of their email
(`alice` for `alice@acme.com`; `Guest` for password/open share-link sessions).
Comments written with a workspace credential resolve through its user's
email, or show the workspace name when that is unknown. `author_role` is
`workspace` when the publishing workspace wrote the comment and `viewer`
otherwise; names are free text, so use the role, not the name, to tell the
team's comments apart. The widget shows a "Team" tag on them.

```http
GET /_au/profile?artifact_key=<key>
POST /_au/profile   {"artifact_key": "<key>", "display_name": "Alice Chen"}
```

`/_au/profile` answers the caller's `{name, default_name, custom, can_edit}`
(the widget's "Commenting as" line). Only an identity that proved its email
can set a name: a verified or recipient-link session, or a signed-in
workspace member. Viewer-session edits apply only within the current artifact;
global profile edits require trusted admin or `/api/v1/me` authentication. A typed email on an `email` gate, a password or open link,
and a delegated agent session get `403 name_requires_verification`. Names are
at most 60 characters, never contain `@`, and lose invisible formatting
characters; an empty name clears it. `status` is `open`, `resolved` or `all`; replies follow
their root for every status filter. Every comment reaches the publishing
agent, so there is no separate "sent" queue (the legacy `status=sent` value
is read as `open`).

Long-poll instead of polling: with `wait` (seconds, at most 25) the request is
held until a comment newer than `since` exists (checked every 2 s) and answers
`[]` with a fresh `next_since` on timeout. Pass `next_since` back as `since`
on the next call. A comment from the boundary second may repeat, so
de-duplicate by `id`; when `has_more` is true `next_since` does not advance,
so re-list with a larger `limit` first.

`POST /_au/comments` creates either a top-level comment or a reply when
`parent_id` is supplied. Include `artifact_key` in the JSON body. `body` is
required; bodies longer than 2,000 characters are truncated to 2,000 without
an error. An optional
`client_ref` (up to 64 characters, unique per artifact) makes the post
idempotent: a retry with the same `client_ref` after a lost response returns
the comment that was already created. `PATCH /_au/comments` accepts
`artifact_key`, `id`, and one of `resolved` (resolve or reopen) or `target`
(re-anchor). A `sent_to_agent` field from older clients is accepted and
ignored.

### Private feedback

With `feedback: "private"`, one artifact can go to several customers without
any of them seeing another's feedback:

- A viewer's `GET` (and long-poll) returns only threads they started, with
  every reply in them, including the workspace's. The widget's badge, pins
  and counts follow.
- The publishing workspace (signed-in members, creator tokens, MCP) sees
  every thread. Comments written while private carry `private: true`.
- Threads the workspace starts while private are internal: no viewer sees
  them.
- Replying to, resolving, reopening or re-anchoring a thread you cannot see
  answers `404 comment_not_found`, the same as a missing one. A `client_ref`
  that belongs to someone else's comment answers `409 client_ref_conflict`.
- Who counts as "the same viewer":
  - A verified identity (email code, Google, a signed-in "Continue as") or a
    share-link identity (`recipient_email`, or `link:{id}`): everyone who
    opens one password or open link shares that link's threads.
  - An unverified email typed on plain `email` access: that session only,
    since anyone can type an address.
- The mode is read when comments are written and listed. Threads written
  while private stay private after switching back to `shared`. Switching to
  `private` hides other viewers' earlier threads, while each viewer keeps
  their own.
- Anonymous readers of a `public` artifact see no threads while it is
  private.

`GET /_au/artifact-context` returns `feedback: "shared" | "private"`, and the
`_au/index.json` descriptor states the mode in `feedback.visibility`. For a
member of the publishing workspace it also returns `role: "publisher"` with
`admin_url` and `share_url`, two links onto the admin origin; it never
returns share links, the allowlist or viewer addresses.

The publisher endpoint `/api/v1/artifacts/{artifact_key}/comments` speaks the
same shapes (`GET` with the same filters including `wait`; `POST` with `body`,
`parent_id`, `page_path`, `target`, `client_ref`; `PATCH` with `id`,
`resolved`). Comments written there, or with a delegated "Hand to your agent"
session on `/_au/comments`, are recorded as `author_kind: "agent"` with the
token's label (`agent_label`), and the widget shows "via agent" on them. Every
creator-side `GET` also records agent presence, which the page shows as
"an agent checked this page N min ago" (`GET /_au/artifact-context` returns
`agent: {watching, last_seen_at, label}`; `watching` is true within 10
minutes).

`page_path` is normalised on write: a trailing `index.html` and trailing slash
are stripped, so `/go/x/`, `/go/x/index.html` and `/go/x` are the one key
`/go/x`; the `page_path` filter accepts any of the three.

`target` (version 3) keeps the earlier fields (`selector`, `label`, `path`,
`text`, `anchors`, `rect`, `version_id`) and adds the element context the
widget captures: `tag`, `caption` (alt, aria-label, title, figcaption or SVG
title), `src` (media file basename), `heading` (the nearest preceding h1–h3),
`index` (nth same-tag sibling), `page_title`, and `viewport` `{w, h, dpr}`.
Comments anchored before this carry `v: 2` targets without the extra fields.

## Webhooks

Push instead of polling: subscribe an HTTPS URL to comment events for one
artifact or for every artifact in the workspace.

```http
POST /api/v1/webhooks
{
  "url": "https://hooks.example.com/artifact-use",
  "artifact": "claims-demo-a1b2c3",
  "events": ["comment.created", "comment.resolved"],
  "secret": "optional, 8 to 256 characters"
}
GET /api/v1/webhooks
DELETE /api/v1/webhooks/{id}
```

- Events: `comment.created`, `comment.replied`, `comment.resolved`,
  `comment.reopened`; omitted `events` means all four. Omit `artifact` to subscribe the whole workspace. At most 20 active
  webhooks per workspace.
- `POST` and `DELETE` require `artifacts:manage_access` (creator tokens have
  it); `GET` requires `artifacts:read`. The response to `POST` carries the
  `secret` once (generated as `whsec_...` when not supplied); `GET` never
  returns it. `url` follows the upstream-backend rules: `https://` to a
  public hostname, no credentials or fragment (a query string is allowed).
- Delivery is `POST {url}` with `Content-Type: application/json` and the
  headers `X-Artifact-Use-Event: <event>`, `X-Artifact-Use-Delivery: <id>`
  (de-duplicate on it) and `X-Artifact-Use-Signature: sha256=<hex
HMAC-SHA256 of the raw body with the secret>`. Any 2xx within 10 s is a
  success; redirects are not followed.
- The first attempt is made right after the write. Failed deliveries are
  retried by the six-hourly maintenance cron with backoff, up to five times,
  then dropped. The backoff (1 m, 5 m, 30 m, 2 h, 12 h) is a minimum gap:
  a retry goes out on the first cron run after it falls due.
  `GET` shows `pending`, `last_delivery_at` and `last_status` per webhook.

Payload:

```json
{
  "event": "comment.replied",
  "artifact": {
    "id": "art_...",
    "url_key": "claims-demo-a1b2c3",
    "url": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/",
    "title": "Claims Demo"
  },
  "comment": { "id": 43, "parent_comment_id": 42, "body": "...", "...": "..." },
  "thread": {
    "id": 42,
    "parent_comment_id": null,
    "body": "...",
    "...": "..."
  },
  "occurred_at": 1758800000
}
```

`comment` is the comment the event is about and `thread` its root (the same
object for a root comment); both use the comment shape above.

## Admin

```http
GET /api/v1/me
PATCH /api/v1/me            {"display_name": "Yash Gupta"}
GET /api/v1/workspaces
GET /api/v1/tokens
POST /api/v1/tokens
GET /api/v1/artifacts
GET /api/v1/artifacts/{artifact_key}
PATCH /api/v1/artifacts/{artifact_key}
DELETE /api/v1/artifacts/{artifact_key}
POST /api/v1/artifacts/{artifact_key}/move
GET /api/v1/artifacts/{artifact_key}/stats
POST /api/v1/artifacts/{artifact_key}/share-links
GET /api/v1/artifacts/{artifact_key}/share-links
DELETE /api/v1/artifacts/{artifact_key}/share-links/{link_id}
GET /api/v1/artifacts/{artifact_key}/versions
POST /api/v1/artifacts/{artifact_key}/versions/{version_id}/promote
GET /api/v1/artifacts/{artifact_key}/versions/{from}/diff/{to}
GET|POST|PATCH /api/v1/artifacts/{artifact_key}/comments
POST /api/v1/webhooks
GET /api/v1/webhooks
DELETE /api/v1/webhooks/{id}
```

`/api/v1/me` returns the credential's `display_name` (what its comments show)
and `PATCH` sets it; `409 email_unknown` when the credential's user has no
known email.

Viewer-side routes live under `/_au/` on the artifact host: the gate
(`/_au/gate/email`, `/_au/gate/start`, `/_au/gate/verify`, `/_au/gate/link`;
see [docs/agent-guide.md](agent-guide.md)), comments
([Viewer Comments](#viewer-comments)), and the workspace-only version history
`GET /_au/versions` ([Versions](#versions)).

User-scoped creator tokens (`"scope": "user"` on `POST /api/v1/tokens`)
publish to any workspace their user belongs to and must send
`X-Artifact-Use-Workspace: <org id or slug>` on every call except
`/api/v1/me` and `/api/v1/workspaces`. Org-scoped tokens (the default) ignore
the header unless it names a different workspace, which is refused with
`workspace_forbidden`.

For compatibility during migration, old `/api/v1/artifacts/{legacy_prefix}/{artifact}` paths are still accepted when they map to an artifact owned by the authenticated org.

Update the public link-preview envelope without republishing file bytes:

```http
PATCH /api/v1/artifacts/{artifact_key}
{
  "title": "Claims review workspace",
  "description": "A concise summary shown in link previews."
}
```

Every artifact shows its title, description and file type in link previews, so the person who was sent a link can tell what it is before opening it. That holds for protected artifacts too: anyone who has the link can read those three, and nothing else. Current gate permissions protect every artifact file.

Gate levels (`gate_level` on publish and on `PATCH`):

- `public`: anyone with the link. A person's first page load in 24 hours is
  recorded as an anonymous view (see "What Counts As A View").
- `email`: the viewer types an email and is let in. The address is
  syntax-checked and its domain must publish an MX or A record (checked over
  DNS-over-HTTPS, fail-open on resolver errors), but it is never verified;
  the admin labels these views "self-reported".
- `verified_email`: the "share with a client" preset. A one-time code proves
  the inbox, so every view is attributable.
- `allowlist`: `verified_email` restricted to listed addresses and domains.

When the deployment enables it (`GATE_GOOGLE_SIGNIN`), browsers on `email`,
`verified_email` and `allowlist` gates can also choose **Continue with
Google**:

- The gate shows the email form first, then "or", then the Google button.
- WorkOS sends the viewer straight to Google. An address Google reports as
  verified passes the gate exactly like an email code (same allowlist, same
  rate limit, same 30-day verified session) and the viewer lands on the
  page. An unverified address falls back to the code instead, with the
  address prefilled.
- The browser stays signed in for 30 days, renewed on use, so every other
  artifact's gate is a single "Continue as <address>" click.
- The address and the click's consent token appear only on top-level page
  loads. The token is bound to the signed-in cookie and the artifact, so a
  script on another artifact can neither read it nor forge the click.
- "Not you? Sign out" on the gate (`POST /_au/gate/signout`) or `/logout`
  forgets the identity.
- It is browser-only: agents keep the code, share links and "Hand to your
  agent".

`PATCH` also accepts `access_preset` as a friendlier alias for the same four
levels: `open`, `email`, `client` (= `verified_email`), `restricted`
(= `allowlist`). No other levels exist.

`PATCH` takes the allowlist as `allowlist: {"emails": [...], "domains":
[...]}` and replaces the stored list. Every entry must be an email address or
a domain (`acme.com`; a leading `@` or `*.` is dropped); entries are
lower-cased and de-duplicated, at most 500 in total. Anything else is
`400 invalid_allowlist` naming the entries, and nothing is stored.

People do the same from the **Share** button on the artifact (shown to
signed-in members of its workspace) or the admin's artifact sheet. Both open
the share sheet at `/admin/share?artifact=<artifact id>`, which needs the
publisher's browser session; it has no token-authenticated equivalent beyond
the routes in this document.

`PATCH` also takes `feedback`: `shared` (the default; every viewer sees every
comment thread) or `private` (each viewer sees only their own threads; see
[Private feedback](#private-feedback)). Anything else is
`400 invalid_feedback`. The artifact carries the mode as `feedback_mode`.

`PATCH` also takes `controls`: `dock` or `bar`. With `dock`, the page is the
whole tab and one floating control sits on it. With `bar`, a browser tab gets
a slim bar above the page and the page runs in a frame under it; comments open
in a panel over it. The bar is not for full-screen apps or pages that must not
run in a frame. Anything else is `400 invalid_controls`. The artifact carries
the choice as `controls_mode`. `publish/html`, `publish/start` and
`publish/upload-session` accept `controls` too. A new artifact published
without it gets `dock`; a republish without it keeps the current choice, so
an artifact first published while `bar` was the default keeps its bar until
someone changes it.

Whichever is set, a request that is not a browser tab opening the page (an
agent, `curl`, `fetch()`, the frame itself) gets the artifact's own HTML from
the same URL.

Every artifact URL is unlisted: responses carry `X-Robots-Tag: noindex,
nofollow`, so only people holding the URL (or a share link) can find it.

### Reading as the publisher

A request carrying a creator token (or MCP OAuth token) of the artifact's
workspace passes the gate for reads — `GET`/`HEAD` of pages, assets and the
`_au/index.json` descriptor — with no viewer session and no view row. An
agent can fetch the URL it just published with the token it already holds;
the gate dance is only for viewers outside the workspace. The upstream `_api/`
proxy still needs a viewer session, because the backend expects a viewer
identity.

### Share links

A share link passes the artifact's gate on the publisher's say-so, at every
gate level, until it expires, is revoked, or reaches its open limit. Every
open (one per viewer session, never per asset) increments `open_count` and
`last_opened_at`. The viewer opens `{artifact url}?v={link_id}`.

```http
POST /api/v1/artifacts/{artifact_key}/share-links
{
  "kind": "password",
  "label": "Board deck",
  "expires_days": 7,
  "max_opens": 3
}
```

Fields: `kind` (`recipient` default, `password`, `open`), `label`,
`recipient_email` and `recipient_label` (recipient links), `passcode` (password
links only; 6–72 characters, generated when omitted), `expires_days` (1–365),
`max_opens` (1–100000).

- `recipient`: the URL itself is the credential for one named person. Views
  are attributed to `recipient_email` (unverified) or, without one, to
  `link:{id}`.
- `password`: the viewer types a passcode; no email is asked. Views are
  recorded as `link:{id}`. The passcode is hashed (PBKDF2-SHA256, per-link
  salt) and returned exactly once, in the creation response.
- `open`: anyone holding the unguessable id passes. Views are `link:{id}`.

The response is the link object plus, for password links, `passcode`:

```json
{
  "id": "3f9c1b2e8a7d4c50",
  "kind": "password",
  "label": "Board deck",
  "recipient_email": null,
  "recipient_label": null,
  "url": "https://artifacts.iofold.com/go/board-deck-a1b2c3/?v=3f9c1b2e8a7d4c50",
  "state": "active",
  "expires_at": 1760000000,
  "revoked_at": null,
  "max_opens": 3,
  "open_count": 0,
  "last_opened_at": null,
  "view_count": 0,
  "created_at": 1759400000,
  "passcode": "kf7m-2pqx-9dn4",
  "note": "Share the url and the passcode separately; ..."
}
```

`GET .../share-links` returns `{"links": [...]}` with the same objects
(`state` is `active`, `expired`, `revoked` or `exhausted`; never a passcode).
`DELETE .../share-links/{link_id}` revokes and returns
`{"ok": true, "id", "state": "revoked"}`; sessions minted through that link
stop working immediately. Creating, listing and revoking all require
`artifacts:manage_access`.

How a viewer or agent passes a link:

- `recipient` and `open`: a browser `GET` with `?v=` is redirected to the
  same URL without the id, with the viewer cookie set; a non-browser `GET`
  (`Accept` without `text/html`) is served inline with the cookie attached.
- `password`: browsers get a passcode form; non-browser clients get `401`
  with `link_kind: "password"` and `link_id`. Exchange the passcode for a
  bearer token with `POST /_au/gate/link` (form fields `artifact_key`,
  `link`, `passcode`; `Accept: application/json`), or send
  `Authorization: Basic base64("{link_id}:{passcode}")` on the artifact URL
  (a view is recorded per request without the bearer). Ten wrong guesses per
  link and IP in 15 minutes answer `429`.
- Expired, revoked or exhausted links answer `410` with `error.code`
  `link_expired`, `link_revoked` or `link_exhausted` (and a plain page for
  browsers).

## Upstream Backend

An artifact may point at one HTTPS backend. Once a viewer has passed the
artifact gate, requests to the reserved `_api/` path under the artifact URL are
forwarded to that backend, so an interactive artifact can talk to a live
service without running its own login and without shipping a credential in
its HTML.

```http
PATCH /api/v1/artifacts/{artifact_key}
{
  "upstream": {
    "base_url": "https://intake.example.com",
    "secret": "backend bearer token"
  }
}
```

- `base_url` must be `https://` to a public hostname: no IP literals,
  credentials, query, or fragment, and never the artifact host itself.
- The artifact must have a non-public gate. Setting an upstream on a `public`
  artifact, or setting `gate_level` to `public` on an artifact with an
  upstream, is refused with `409 upstream_requires_gate`; the proxy also
  answers `403 upstream_requires_gate` as a backstop, because a public
  artifact would hand the stored secret to anyone.
- On an `allowlist` artifact every `_api/` request re-checks the artifact's
  _current_ allowlist against the viewer session's email, not just the gate
  pass that minted the session. A session from a `password` or `open` share
  link, a recipient link or signed-in workspace member whose address is not
  listed, and an address removed from the allowlist after its session was
  minted all get `403 email_not_allowed`.
- The proxy is rate-limited to 120 requests per minute per viewer and 1200 per
  artifact; excess requests receive `429 upstream_rate_limited` with
  `Retry-After`.
- `secret` is optional and write-only. Setting `upstream` replaces both fields;
  `"upstream": null` removes the backend.
- `GET /api/v1/artifacts/{artifact_key}` returns `upstream: { base_url, path,
has_secret, updated_at }` or `null`. The secret is never returned.

How a proxied request reaches the backend:

```http
GET  {artifact url}_api/api/items?x=1   ->  GET  {base_url}/api/items?x=1
POST {artifact url}_api/api/items       ->  POST {base_url}/api/items
```

- `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, and `DELETE` are forwarded; bodies up
  to 10 MiB; 60 s upstream timeout (`504 upstream_timeout`), unreachable
  backend `502 upstream_unreachable`, no backend configured `404 no_upstream`,
  viewer not on the current allowlist `403 email_not_allowed`, public
  artifact `403 upstream_requires_gate`.
- Forwarded request headers: `Accept`, `Accept-Language`, `Content-Type`,
  `If-None-Match`, `If-Modified-Since`, `Range`, plus
  `Authorization: Bearer <secret>` (when set), `X-Artifact-Key`,
  `X-Artifact-Viewer-Email` (the gate email, empty on public artifacts),
  `X-Artifact-Viewer-Verified` (`1`/`0`), `X-Artifact-Viewer-Id`, and
  `X-Forwarded-For`. Cookies and other viewer headers are not forwarded.
- Returned response headers are limited to content and caching metadata
  (`Content-Type`, `Content-Disposition`, `Content-Language`,
  `Content-Range`, `Accept-Ranges`, `ETag`, `Last-Modified`, `Retry-After`,
  `Vary`, `X-Request-Id`); `Cache-Control` is always `private, no-store`. The
  backend's cookies and CORS headers never reach the viewer.
- Without a viewer session the path answers the machine-readable gate (`401`
  JSON) regardless of `Accept`; the page must be opened through the gate first.

## What Counts As A View

A view row means a person's browser was served the artifact, once per way of
getting in. It is written when:

- an `email`, `verified_email` or `allowlist` gate is passed (a 30-day viewer
  session is minted; later page and asset loads inside that session are not
  new views);
- a share link passes the gate (`source: "link"`);
- a signed-in member of the publishing workspace passes through the gate
  (`source: "session"`);
- a `public` artifact's HTML page is served to a browser that has not been
  seen on that artifact in the last 24 hours (`source: "public"`). A
  `au_seen_<artifact id>` cookie scoped to the artifact path is the window;
  nothing is asked of the viewer, so the identity is `public:<ip hash>`.

Every row is classified from the `User-Agent` at insert time:

| `kind`       | who                                                       | examples                                                                                                                                                                                                             |
| ------------ | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `human`      | a browser driven by a person (the default)                | Chrome, Safari, Firefox                                                                                                                                                                                              |
| `agent`      | a coding agent or assistant fetching the page             | `claude-code/*`, `codex-mcp-client/*`, `Claude-User`, `ChatGPT-User`, `Hermes-Agent`, `opencode`, `cursor`, `kiro`, `Hypermodel-*`                                                                                   |
| `automation` | headless browsers, HTTP clients, link unfurlers, empty UA | `HeadlessChrome`, `curl`, `python-requests`/`httpx`/`urllib`, `aiohttp`, `node`/`undici`, `Bun`, `Go-http-client`, `Wget`, Slackbot, facebookexternalhit, Twitterbot, WhatsApp, TelegramBot, Discordbot, LinkedInBot |

Never a view: asset requests (CSS, JS, images, fonts), `HEAD` requests, reads
with a creator token or MCP OAuth token (an agent fetching what it published),
the publisher's own signed-in session on a public artifact, and anything
classified `agent` or `automation` on the public path. Gate passes by agents
and automation are still recorded, tagged with their kind, so they can be
shown separately rather than silently mixed in.

`GET /api/v1/artifacts/{artifact_key}/stats` returns:

```json
{
  "views": {
    "total": 12,
    "unique_viewers": 7,
    "last_ts": 1758700000,
    "people": 9,
    "agents": 3,
    "unique_people": 5,
    "self_reported": 4,
    "verified": 3,
    "via_link": 1,
    "public": 2
  },
  "recent": [
    {
      "email": "…",
      "verified": 1,
      "kind": "human",
      "source": "gate",
      "ts": 1758700000,
      "referrer": null
    }
  ]
}
```

`total`, `unique_viewers` and `last_ts` count every row. `people` is rows
with `kind: "human"`; `agents` is everything else. The remaining fields are
facets of `people`: `verified` (one-time code or WorkOS login), `via_link`
(a share link on the row; may also be verified), `public` (the public path),
and `self_reported` (the plain `email` gate took the viewer's word: not
verified, no link, not public). The admin dashboard's headline numbers and
daily chart use people only; agents are a toggle. No email domain is ever
excluded by name: `kind` is the only mechanism.

## Versions

Every completed publish is kept as an immutable version. The stable URL
serves the artifact's _current_ version; every version stays reachable at
its own address for the publishing workspace (viewers are redirected to the
current version), and rolling back is promoting an older version.

```http
GET  /api/v1/artifacts/{artifact_key}/versions
POST /api/v1/artifacts/{artifact_key}/versions/{version_id}/promote
GET  /api/v1/artifacts/{artifact_key}/versions/{from}/diff/{to}
GET  /_au/versions?artifact_key={artifact_key}
```

### Change notes

`POST /api/v1/publish/html`, `POST /api/v1/publish/start` and
`POST /api/v1/publish/upload-session` (and the MCP publish tools, the CLI
and client-core `publishFolder`) accept an optional `change_note`: one line
saying what the publish changed, e.g. `"Moved demo controls into the
header"`. Control characters, newlines and runs of whitespace collapse to
single spaces; a note longer than 280 characters after that is refused with
`400 change_note_too_long` before anything is written. The note is stored on
the version and returned as `change_note` in publish results, the versions
list and `/_au/versions` (`null` when none was given). The workspace reads
version history by these notes, so agents should send one on every
republish together with `base_version_id`.

### Listing

`GET .../versions` returns `{"versions": [...]}`, newest first, complete
versions only (drafts and interrupted uploads never appear):

```json
{
  "versions": [
    {
      "id": "ver_3f9c…",
      "created_at": 1759400000,
      "completed_at": 1759400012,
      "file_count": 12,
      "total_size": 4194304,
      "entrypoint": "index.html",
      "created_by": "user_01…",
      "change_note": "Moved demo controls into the header",
      "current": true,
      "url": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/_v/ver_3f9c…/"
    }
  ]
}
```

Requires `artifacts:read`.

### History for the page

`GET /_au/versions?artifact_key={artifact_key}` backs the publisher-only
Versions section of the comments widget; the admin's Versions panel shows
the same history. It answers only the publishing workspace (a creator or
OAuth token of the owning workspace, or a signed-in member's browser on the
artifact's own pages); everyone else gets `403 workspace_only`, so viewers
are never told that other versions exist. The response is
`{"current_version_id", "versions": [...]}`: the latest 20 complete
versions, each shaped like the listing above plus `comments`
(`{total, open}` threads left on that version) and `changes`
(`{added, removed, changed}` file counts against the version before it;
`null` for the first version).

### Viewing a prior version

Every version is served at `{artifact url}_v/{version_id}/[path]`. The
reserved `_v` segment can never collide with a published file (leading
underscores are refused at upload). Under that prefix:

- Only the publishing workspace can open it: a creator or OAuth token of the
  owning workspace, or a signed-in member's browser (which then passes the
  gate through the SSO auto-pass as on the stable URL). Every other request,
  viewer session or not, is answered `302` to the same path under the stable
  URL, so viewers only ever see the current version and nothing a later
  publish removed can leak through an old link.
- Files resolve within that version, so a page's relative assets are the
  ones it was published with; `_au/index.json` describes that version.
- Responses carry `X-Artifact-Version: {version_id}` (the stable URL
  carries it too, naming the current version) and
  `X-Robots-Tag: noindex, nofollow`.
- A browser is told which version it is looking at ("Not the current
  version · from {date} · Open current"): in a strip between the bar and the
  page, or, when the page is the whole tab (`dock`), in a strip at the top of
  the page. Agents (`Accept` without `text/html`) get the page as-is.
- Comments left from a version view carry that `version_id`, and their
  `page_path` is the `_v/…` path they were left on.
- An unknown id, a draft, or a version of another artifact is `404`
  `version_not_found`.

### Promote (and roll back)

`POST .../versions/{version_id}/promote` makes that version current: the
stable URL serves it from the next request and `updated_at` moves forward.
Rolling back _is_ promoting an older version; nothing is deleted and the
newer versions stay listed and viewable by the workspace, so rolling forward
again is another promote.

```json
{
  "ok": true,
  "artifact": { "...": "...", "current_version_id": "ver_3f9c…" },
  "version_id": "ver_3f9c…",
  "changed": true,
  "links": {
    "artifact": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/",
    "version": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/_v/ver_3f9c…/",
    "review": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/"
  },
  "note": "The stable URL now serves version ver_3f9c…. …"
}
```

Only a completed version of this artifact qualifies: a draft answers `409`
`version_not_complete`, an id that belongs to another artifact `404`
`version_not_found`. Promoting the version that is already current is a
no-op (`"changed": false`). Requires `artifacts:publish`.

### Diff

`GET .../versions/{from}/diff/{to}` compares two versions file by file.
`{from}` and `{to}` are version ids, or `current` (the version the stable
URL serves) or `previous` (the complete version before the current one),
so "what changed in the last publish" is `.../versions/previous/diff/current`.

```json
{
  "from": "ver_old…",
  "to": "ver_new…",
  "from_created_at": 1759300000,
  "to_created_at": 1759400000,
  "files": [
    {
      "path": "index.html",
      "status": "changed",
      "size_from": 130212,
      "size_to": 130480,
      "sha_from": "…",
      "sha_to": "…",
      "diff": "--- a/index.html\n+++ b/index.html\n@@ -41,7 +41,7 @@\n …"
    },
    {
      "path": "assets/chart.png",
      "status": "changed",
      "size_from": 8123,
      "size_to": 9001,
      "sha_from": "…",
      "sha_to": "…"
    },
    {
      "path": "notes.md",
      "status": "added",
      "size_from": null,
      "size_to": 512,
      "sha_from": null,
      "sha_to": "…"
    }
  ],
  "summary": { "added": 1, "removed": 0, "changed": 2, "unchanged": 9 },
  "truncated": false
}
```

- `status` is `added`, `removed`, `changed` or `unchanged` (by content hash;
  by size and bytes for files published before hashes were recorded).
- `diff` is a unified text diff (three lines of context) for changed
  text-like files: html, htm, js, mjs, css, json, txt, md, svg, xml, csv,
  and anything served as `text/*`. Binary files are reported by status only.
- Budgets: files over 200 KB are not diffed; at most 50 files carry a
  `diff`; the diffs together stay under 300 KB. Past any cap the response
  sets `"truncated": true` and the remaining changed files keep their status
  without a `diff`. Very different files fall back to a whole-file
  replacement diff rather than a minimal one.
- Requires `artifacts:read`. A `from` or `to` that is not a completed
  version of this artifact is `404` `version_not_found`.

### Base version on republish

`POST /api/v1/publish/html`, `POST /api/v1/publish/start` and
`POST /api/v1/publish/upload-session` accept an optional `base_version_id`:
the version the caller last published or read. When it is present and is
not the artifact's `current_version_id`, the request is refused with

```json
{
  "error": {
    "code": "version_conflict",
    "message": "the artifact's current version is ver_new…, not base_version_id ver_old…: …",
    "current_version_id": "ver_new…",
    "current_created_at": 1759400000,
    "current_url": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/_v/ver_new…/",
    "base_version_id": "ver_old…"
  }
}
```

as `409`, before any draft, file or artifact row is created. The loop that
keeps two agents (or an agent and a person) from silently clobbering each
other's work:

1. Publish; remember `version_id` from the response.
2. On the next republish of the same artifact, pass that id as
   `base_version_id`, with a one-line `change_note`.
3. On `409 version_conflict`, read the current version (the `diff` route
   with `from` = your `base_version_id`, `to` = `current` shows exactly what
   changed), merge, and republish with `base_version_id` set to the
   `current_version_id` from the error.

Omitting `base_version_id` keeps the previous behaviour: the republish
always lands. A `base_version_id` sent for an artifact that does not exist
yet is also a conflict (`current_version_id: null`).

### Links in publish results

Every successful publish response (`publish/html`, upload completion, and
the MCP publish tools) carries `links`, `change_note` and `next`:

```json
{
  "links": {
    "artifact": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/",
    "version": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/_v/ver_3f9c…/",
    "review": "https://artifacts.iofold.com/go/claims-demo-a1b2c3/"
  },
  "change_note": "Moved demo controls into the header",
  "next": "To update this artifact, republish with artifact \"claims-demo-a1b2c3\", base_version_id \"ver_3f9c…\" and a one-line change_note saying what changed."
}
```

`artifact` is the stable URL, `version` is this version's own address (it
keeps serving these exact files after later republishes, for the publishing
workspace; viewers are redirected to the stable URL), and `review` is
the reviewer-facing link — today the stable URL; the key is kept so a
distinct review surface can replace it without changing callers.
`GET /api/v1/artifacts` and `GET /api/v1/artifacts/{artifact_key}` carry the
same object for the current version.

## Browser isolation and revocation

Browsers follow stable links to an artifact-specific host configured through
`ARTIFACT_HOST_SUFFIX`. Trusted sign-in and Google callbacks return through a
single-use, 60-second handoff bound to destination-browser state. Viewer routes
on an artifact host accept only that artifact. `__Host-` cookies cannot be
shared or shadowed through a parent domain. Browser mutations check Origin;
viewer comment/profile/token writes require JSON. Origin-less agent HTTP calls
remain supported.

A deployment may instead keep artifacts on the stable origin
(`ARTIFACT_SHARED_ORIGIN = "true"`, see `docs/DEPLOY.md`): links then serve the
page directly with no redirect or handoff, and artifacts are not isolated from
the admin or from each other.

Protected static files and upstream responses use
`Cross-Origin-Resource-Policy: same-origin` so another artifact cannot load
them as credentialed cross-origin scripts or other resources. Own-origin
loading works; public static resources remain reusable. JSON responses also
use same-origin resource policy and `X-Content-Type-Options: nosniff`.

Allowlist changes and share-link revocation/expiry apply to existing file,
comment, profile and delegated-token requests. Workspace membership caches last
at most five minutes and expire closed on directory failure. Pending comment
polls reauthorize before returning. Protected assets use `private, no-store`.

Delegated tokens cannot mint replacements or outlive their source session. Link
open limits are claimed atomically. Password attempts are limited to ten per
link and IP and thirty across all IPs per fifteen minutes; successful opens do
not consume the aggregate failure budget. Failed discovery is limited across
artifact keys per IP. Read-only statistics omit share-link bearer IDs and URLs.
Upstream redirects follow only the configured backend origin, with a bounded
redirect count.
