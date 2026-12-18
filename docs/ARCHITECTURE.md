# Architecture

## Core Flow

```text
agent / CLI / MCP
  -> WorkOS OAuth bearer token or au_ creator token
  -> Artifact Use REST API
  -> Cloudflare Worker
  -> D1 metadata + R2 static files
  -> Browser Rendering + R2-cached social preview images
  -> stable public artifact URL
```

Cloudflare remains the hosting backend, but Cloudflare API credentials are not distributed to agents.
The Worker owns R2 writes through its binding.

## Ownership

Creators authenticate with WorkOS, or with a creator token minted from a WorkOS session at `/admin/connect`. A creator token is `au_` and 32 random letters and digits; only its hash is stored, in the row that says whose it is, for which workspace and until when, so verifying it is one lookup. Tokens minted before migration 0025 are the older signed kind (`au_creator_<payload>.<signature>`, about 520 characters) and are accepted until they expire. For WorkOS tokens the Worker expects a JWT with an organization identifier and permissions or OAuth scopes.
Read/write authorization is configurable, so a hosted deployment can start with WorkOS `openid` scopes and later tighten to dedicated `artifacts:*` scopes.
Artifacts are owned by WorkOS organization IDs. `created_by` must be a WorkOS `user_...` id.

Public artifact URLs use the `/go` prefix followed by an artifact slug and six-character code from the artifact id:

```text
/go/{artifact_slug}-{code}/
/go/{artifact_slug}-{code}/assets/app.js
```

R2 object keys use immutable IDs:

```text
orgs/{org_id}/artifacts/{artifact_id}/versions/{version_id}/files/{path}
```

## Versioning

Every publish creates a draft row in `artifact_versions`.
Files upload into that draft.
`complete` validates file existence and flips `artifacts.current_version_id`.
Readers never see partial uploads.
A version may carry a one-line `change_note` from the publishing agent, which version history shows instead of a diff.
Prior versions are served under `_v/{version_id}/` to the publishing workspace only; viewers always get the current version.

## Public Preview Envelope

Every artifact exposes its title, description and entrypoint type to anyone who has its link, whatever the gate: a shared link has to say what it is before the person decides to open it. A protected artifact's preview carries nothing else, and does not say how the artifact is gated. The Worker injects Open Graph, X card, canonical, and artifact-favicon tags at the start of HTML heads. Known link-preview crawlers receive a small metadata document for every artifact type; they never receive gated artifact bytes, viewer sessions, tracked-share recipients, or share capability IDs.

Preview images are deterministic 1200×630 proof sheets rendered through the `BROWSER` binding and cached in R2 under a versioned metadata revision. Every card renders title, description, and entrypoint type. Protected cards are not publicly cached, and their image URL leaves out the version id.

## Folder Artifacts

A folder artifact is a static website with an `index.html` entrypoint and related assets.
The manifest lists every path, content type, size, and SHA-256 hash.

HTTP MCP can publish small multi-file artifacts through inline file payloads.
Large or multi-file uploads default to `artifact_upload_session`: the tool returns a short-lived upload token and the agent `PUT`s each file straight to the Worker, so bytes never pass through MCP. The CLI and local stdio MCP remain for harnesses that cannot make those HTTP calls, because a remote HTTP MCP server cannot inspect a client's filesystem.

Recommended v1 limits:

- 95 MiB per package.
- 75 MiB per file.
- 200 files.
- 512 characters per path.

## Gates

Viewer gates are intentionally DocSend-style:

- `public`: no gate.
- `email`: self-asserted email.
- `verified_email`: one email contains both a magic link and an OTP code.
- `allowlist`: email/domain allowlist plus verified email.

Future SSO gates can be added without changing creator auth.

## Upstream Proxy

An artifact may name one HTTPS backend (`artifact_upstreams`, one row per
artifact). The reserved `_api/` path under the artifact URL forwards to it
after the gate check in `servePublic`, so the backend inherits the artifact's
viewer gate instead of running its own login: the Worker attaches the stored
bearer secret and the viewer's gate identity (`X-Artifact-Viewer-Email`), the
published HTML holds no credential, and the backend only ever sees requests
from viewers who passed the gate. On `allowlist` artifacts every proxied
request re-checks the current allowlist against the session's email. Request
and response headers are allowlisted, upstream cookies are dropped, and
proxied responses are never cached. Upstream URLs are limited to public hostnames over HTTPS; the secret is
write-only through the API.

## The bar, the dock and the frame

An artifact has a `controls_mode`: `dock` or `bar` (`src/shell.ts`). A new
artifact gets `dock`; `bar` is chosen per artifact, at publish, in the admin
sheet or by API. The column's own default is still `bar` (migration 0024), so
the worker names the mode when it creates an artifact, and artifacts published
before `dock` became the default keep the bar they have.

- **bar**: a browser tab that opens an artifact page gets a small document of
  ours, the shell: a bar (title, version, who can open it, Comments, Share,
  the agent hand-off, a menu) above a frame that loads the artifact from the
  same URL. Comments open in a panel that floats over the right of the frame;
  the frame keeps its width, so the artifact does not reflow. The panel is
  as tall as its contents, up to 560 px until the reader drags its bottom
  edge to a height of their own (remembered per browser); the agent hand-off
  shows alone, at the height of its three-line prompt. The panel
  leaves the page's own scrollbar clear, can be dragged by its header to the
  left side, and steps aside to a strip on the edge when it would cover an
  element the reader asked to locate or is re-anchoring a comment to. On a
  phone it is a sheet. Nothing of ours is drawn on the artifact.
  A reader who would rather not have the bar picks **Hide the bar** in its
  menu: the widget sets the `au_bare=reader` cookie for the artifact's path
  (the cookie a frame-refusing page gets, with the reader's value and a
  year's life) and reloads, the server serves the page itself, and the dock
  it carries offers **Show the bar**, which removes the cookie. It is the
  reader's setting only; the artifact's `controls` are untouched.
- **dock**: the artifact is the whole tab and one floating control sits on
  it. It moves away from the page's own fixed controls, can be dragged to any
  corner and tucked to the edge. Nothing is framed, so it suits every page,
  full-screen apps and pages that must not run in a frame included. Its
  comments panel opens beside it, in the same corner and clear of the dock:
  above a dock at the bottom of the window, below one at the top. Like the
  panel under the bar it is as tall as its contents, up to 560 px until the
  reader drags its free edge (the top one above a bottom dock) to a height of
  their own, and the agent hand-off shows alone at its own height. A reader
  who drags the panel by its header puts it where they like for the session.
  On a phone it is a sheet.

One URL has two answers, told apart by `Sec-Fetch-Dest`. A top-level
navigation (`document`) gets the shell. The frame under it (`iframe`), and
every agent, `curl` and `fetch()`, gets the artifact's own bytes exactly as
before the bar existed. The shell is served only after the gate passes and
only where artifact HTML is live (the artifact's own host, or the site origin
under `ARTIFACT_SHARED_ORIGIN`); browsers that send no `Sec-Fetch-Dest` get
the page with the dock.

The widget is one file in three parts. In the shell it is the **host**: the
bar and the comments panel. Inside the frame it is the **page**: it draws only
what must sit on the artifact (the outline, pins, the element picker) and
takes orders from the host over `postMessage`. On a dock-mode page it is
both. Messages are `{au: 1, key, type}`; each end checks the sender's window
and origin and the artifact key, and the page acts on nothing until the host
has answered its hello. The page reports where it is (including client-side
routes), so the tab's address and title follow the frame and a reload or a
copied link lands on the same page.

Around the frame:

- A link that leaves the artifact leaves the frame (`target="_top"`).
- A frame cannot show the gate. A framed request without access gets a small
  page that sends the tab to the gate (under our bar) or offers the page in a
  new tab (embedded elsewhere).
- Error pages for framed requests allow same-origin framing.
- The bar describes one version. The page says which version it is in its
  hello; when that is not the bar's (an old version's "Open current", a
  publish since the bar was drawn), the tab starts over at the page's
  address so the bar and the comments match what is shown.
- An address that names one version (`_v/{version_id}/`) gets a notice with
  the way back to the stable link. The shell draws it between the bar and
  the frame; the framed page is served without the strip it would carry as a
  whole tab, which lies over the top of the page.
- Ctrl/Cmd+P prints the page, not the bar. The browser's own Print gives the
  frame the page's full height for the print.
- A page that refuses to be framed sends the tab to its own address, which
  is the shell again. The server marks a tab that a script on this origin
  sent there with nobody asking (`Sec-Fetch-Site: same-origin`, no
  `Sec-Fetch-User`). Three of those in a row, each within seconds of an
  untouched shell leaving, and the shell sets `au_bare=1` on the artifact's
  path for 30 minutes; the server then stops framing it. Such an artifact
  should be set to `dock`. Safari sends no `Sec-Fetch-User` at all, so there
  a person's click on a same-origin link is marked too; it does not count,
  because the shell they left had been touched.
- Back and Forward step through the pages visited in the frame, and the
  address follows. One limit is Safari's own (any page with a frame has it):
  after a reload on an inner page, the first Back does nothing.

The shell holds the same and no more than the widget always did: a link to
the share sheet and to the admin, for members only. Under
`ARTIFACT_SHARED_ORIGIN` the frame is same-origin with the shell, so the bar
is a layout, not a security boundary.

## Browser isolation and current grants

Stable links remain on `SITE_BASE_URL`. Interactive documents run on a dedicated
`a-<artifact-id>.<ARTIFACT_HOST_SUFFIX>` origin. The trusted origin keeps publisher
auth, Google callbacks, admin, REST, and MCP. Agent reads through stable links
still receive original bytes, with a restrictive browser sandbox CSP.
Without the suffix, uploaded pages are served inert under that sandbox unless
the deployment sets `ARTIFACT_SHARED_ORIGIN = "true"`, which runs them on
`SITE_BASE_URL` as before isolation existed: uploaded scripts are then
same-origin with the admin (see `docs/DEPLOY.md`).

The destination establishes independent signed state for each navigation. The
trusted origin then issues a single-use, 60-second database ticket bound to its
nonce hash and artifact. A different browser cannot redeem it. Authentication
cookies use the browser-enforced `__Host-` prefix, Secure and Path=/, without
Domain. Artifact hosts accept only their own files and viewer endpoints;
cookies, localStorage and service workers are isolated. Browser mutations check
Origin; Origin-less agent HTTP calls remain supported.

Protected file and upstream responses also set
`Cross-Origin-Resource-Policy: same-origin`. Separate origins alone do not block
classic cross-origin script/resource inclusion with ambient browser cookies.
The resource policy prevents another artifact from embedding private assets;
own-origin assets and public shared resources remain usable. JSON responses
carry the same resource policy and `X-Content-Type-Options: nosniff`.

Workspace grants carry a user id checked against current membership. The
five-minute membership cache expires closed during directory outages. Long-poll
comment reads reauthorize before returning. Protected files use
`private, no-store`, including assets with content hashes.
