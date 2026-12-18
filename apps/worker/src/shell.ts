// The page around an artifact. By default a browser that opens an artifact
// gets a small document of ours (the shell): a bar with the title, comments,
// Share and the agent hand-off, and under it a frame that loads the artifact
// itself from the same URL. Nothing of ours is then drawn on top of the
// artifact, and comments get a column of their own beside it.
//
// One URL, two answers, told apart by what the browser says it is loading:
// a top-level navigation gets the shell, the frame inside it (and every agent,
// curl and fetch()) gets the artifact's bytes as before.
//
// An artifact set to `dock` is never framed: it is served as it was before
// the bar existed, with one floating control drawn on the page.
import type { Artifact, ArtifactVersion, ControlsMode, Env } from "./types";
import { DEFAULT_CONTROLS_MODE } from "./types";
import { abuseMailto } from "./abuse";
import { readCookie } from "./auth";
import { isTrustedOrigin, sharedOriginArtifacts } from "./origins";
import { injectArtifactMetadata } from "./preview";
import type { VersionNotice } from "./versions";
import { topLevelNavigation } from "./viewer-identity";
import { FEEDBACK_WIDGET_JS } from "./widget/feedback.generated";
import {
  bearerToken,
  escapeHtml,
  publicArtifactPath,
  publicArtifactUrl,
  siteBaseUrl,
} from "./util";

export const CONTROLS_MODES: readonly ControlsMode[] = ["dock", "bar"];

// The dock unless the artifact was set to the bar.
export function controlsMode(
  artifact: Pick<Artifact, "controls_mode">,
): ControlsMode {
  return isControlsMode(artifact.controls_mode)
    ? artifact.controls_mode
    : DEFAULT_CONTROLS_MODE;
}

export function isControlsMode(value: unknown): value is ControlsMode {
  return value === "bar" || value === "dock";
}

// The name the shell gives its frame. The widget inside an artifact page
// reads it to know it is under the bar and must not draw controls of its own.
export const FRAME_NAME = "au-artifact";

// A navigation inside a frame, ours or anybody's.
export function framedNavigation(request: Request): boolean {
  const dest = request.headers.get("Sec-Fetch-Dest");
  return (
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    (dest === "iframe" || dest === "frame")
  );
}

// The page is being loaded into the frame under our bar: a framed navigation
// from this origin, for an artifact that gets the bar. What the shell already
// says around the page (which version this is) is then left off the page.
export function framedByShell(request: Request, artifact: Artifact): boolean {
  return (
    controlsMode(artifact) === "bar" &&
    framedNavigation(request) &&
    request.headers.get("Sec-Fetch-Site") === "same-origin"
  );
}

// Set by the shell itself when it keeps getting reloaded within seconds: a
// page that refuses to be framed sends the tab back to its own address, which
// is the shell again. The cookie is scoped to the artifact's path and tells
// the server to stop framing it for a while; the page then gets the dock.
export const BARE_COOKIE = "au_bare";
// The same cookie with this value is the reader's own choice ("Hide the bar"
// in the bar's menu): no time limit that matters, and the dock it leaves on
// the page offers "Show the bar" to undo it.
export const BARE_BY_READER = "reader";

// Did this reader hide the bar of an artifact that would otherwise have one?
export function barHiddenByReader(
  request: Request,
  artifact: Artifact,
): boolean {
  return (
    controlsMode(artifact) === "bar" &&
    readCookie(request, BARE_COOKIE) === BARE_BY_READER
  );
}

// Does this request get the shell instead of the artifact's own HTML?
// Only a browser tab opening the page. The frame under the bar has to be able
// to run the artifact, so the shell exists only where artifact HTML is live:
// on the artifact's own host, or on the site origin when a deployment chose
// ARTIFACT_SHARED_ORIGIN. (Without either, artifact HTML is served inert and
// unframeable, and stays exactly that.)
export function wantsShell(
  request: Request,
  env: Env,
  artifact: Artifact,
): boolean {
  return (
    controlsMode(artifact) === "bar" &&
    request.method === "GET" &&
    topLevelNavigation(request) &&
    !bearerToken(request) &&
    !readCookie(request, BARE_COOKIE) &&
    (sharedOriginArtifacts(env) || !isTrustedOrigin(request, env))
  );
}

// JSON for an inline <script>: no `</script>`, no line separators.
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// What every copy of the widget is told, whichever role it plays.
export function widgetConfig(
  env: Env,
  artifact: Artifact,
  versionId: string,
  shareUrl: string | null,
  options: { barHidden?: boolean } = {},
): Record<string, unknown> {
  return {
    artifactKey: artifact.url_key,
    versionId,
    gateLevel: artifact.gate_level,
    basePath: publicArtifactPath(env, artifact.url_key),
    // Where "Publish your own artifact" goes.
    siteUrl: siteBaseUrl(env),
    ...(options.barHidden ? { barHidden: true } : {}),
    // Members only: links onto the trusted origin, nothing else (the widget
    // may share a realm with the artifact).
    ...(shareUrl
      ? {
          shareUrl,
          adminUrl: shareUrl.replace(
            /\/admin\/share\?artifact=.*$/,
            `/admin?open=${encodeURIComponent(artifact.id)}`,
          ),
        }
      : {}),
    abuseUrl: abuseMailto(env, {
      artifactKey: artifact.url_key,
      artifactUrl: publicArtifactUrl(env, artifact.url_key),
    }),
  };
}

export function widgetTags(config: Record<string, unknown>): string {
  const widget = FEEDBACK_WIDGET_JS.replace(/<\/(script)/gi, "<\\/$1");
  return `<script>window.__AU_FEEDBACK__=${scriptJson(config)};</script><script>${widget}</script>`;
}

// Layout only: the bar's own look comes with the widget, which fills #au-bar
// and #au-col. The bar's box is reserved here so nothing moves when it does.
const SHELL_CSS = [
  "html,body{height:100%;margin:0}",
  'body{display:flex;flex-direction:column;overflow:hidden;background:#eef2f1;color:#17201d;font:13px/1.4 ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}',
  "#au-bar{flex:0 0 44px;min-width:0;box-sizing:border-box;border-bottom:1px solid #c9d5d1;background:#eef2f1}",
  // One version's own address: said between the bar and the page, so it
  // covers neither. It wraps on a phone, where the bar has no room for it.
  "#au-note{flex:0 0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:2px 12px;padding:7px 12px;border-bottom:1px solid #e2cd8c;background:#fff5d6;color:#4a3900}",
  "#au-note.is-current{border-bottom-color:#c9d5d1;background:#f7faf9;color:#3a4a45}",
  "#au-note a{color:#0c585b;font-weight:650}",
  "#au-stage{flex:1 1 auto;min-height:0;display:flex;position:relative}",
  "#au-frame{flex:1 1 auto;min-width:0;width:100%;height:100%;border:0;background:#fff}",
  // Printing from the browser's own menu prints this document, so the bar
  // and the comments step aside and the frame is given the page's height
  // (the widget sets it on beforeprint).
  "@media print{html,body{height:auto;overflow:visible;display:block;background:#fff}#au-bar,#au-note,#au-col,.au-layer{display:none!important}#au-stage{display:block}#au-frame{display:block;width:100%}}",
].join("");

// What the frame may ask the browser for. Same-origin frames already inherit
// the page's permissions; the list matters once the frame is on another host.
const FRAME_ALLOW =
  "clipboard-read; clipboard-write; fullscreen; autoplay; web-share";

export function renderShell(
  request: Request,
  env: Env,
  artifact: Artifact,
  version: ArtifactVersion,
  options: {
    contentType: string;
    shareUrl: string | null;
    descriptorUrl: string;
    // Set when the address names one version rather than the stable link.
    notice?: VersionNotice | null;
  },
): Response {
  const url = new URL(request.url);
  const src = `${url.pathname}${url.search}`;
  const title = escapeHtml(artifact.title);
  // A script on this origin sent the tab here and no person asked for it:
  // not the address bar (`none`), not a click (`Sec-Fetch-User`). That is
  // what a framed page does when it refuses to be framed and sends the tab
  // to its own address; the shell counts these to break the loop.
  const scripted =
    request.headers.get("Sec-Fetch-Site") === "same-origin" &&
    !request.headers.get("Sec-Fetch-User");
  const config = {
    ...widgetConfig(env, artifact, version.id, options.shareUrl),
    mode: "host",
    title: artifact.title,
    publishedAt: version.completed_at || version.created_at,
    ...(scripted ? { scripted: true } : {}),
  };
  // The frame starts on the address in the tab; a #fragment never reaches the
  // server, so one line carries it across (`#au=<id>` is the bar's own).
  const carryHash =
    '(function(){var f=document.getElementById("au-frame"),h=location.hash;' +
    "if(h&&!/^#au=\\d+$/.test(h))f.src=location.pathname+location.search+h})()";
  const notice = options.notice;
  const note = notice
    ? `<div id="au-note"${notice.current ? ' class="is-current"' : ""} role="status" data-au-version="${escapeHtml(notice.versionId)}">` +
      `<span>${notice.html}</span><a href="${escapeHtml(notice.href)}">${notice.action}</a></div>`
    : "";
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${title}</title><style>${SHELL_CSS}</style></head><body>` +
    `<div id="au-bar"></div>${note}<div id="au-stage">` +
    `<iframe id="au-frame" name="${FRAME_NAME}" title="${title}" src="${escapeHtml(src)}" allow="${FRAME_ALLOW}" allowfullscreen></iframe>` +
    `<div id="au-col"></div></div><script>${carryHash}</script>` +
    `${widgetTags(config)}</body></html>`;
  return new Response(
    injectArtifactMetadata(html, env, artifact, options.contentType),
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Content-Type-Options": "nosniff",
        // Ours to frame, nobody's to frame us: the bar carries Share.
        "Content-Security-Policy": "frame-ancestors 'none'",
        "X-Frame-Options": "DENY",
        Vary: "Sec-Fetch-Dest, Sec-Fetch-Mode",
        Link: `<${options.descriptorUrl}>; rel="describedby"; type="application/json"`,
        // Not X-Artifact-Version: this response carries none of the
        // artifact's bytes (see protectTrustedArtifactContent).
        "X-Artifact-Shell": version.id,
      },
    },
  );
}

// A frame cannot show the gate (the gate refuses to be framed, so nobody can
// dress it up). When the page under the bar loses its access mid-visit, or
// another site embeds a protected artifact, the frame gets this instead: under
// our own bar it sends the whole tab to the gate, anywhere else it offers the
// page in a tab of its own.
export function frameGateBounce(request: Request): Response {
  const ours = request.headers.get("Sec-Fetch-Site") === "same-origin";
  const href = escapeHtml(request.url);
  const body = ours
    ? `<h1>Your access to this page has ended</h1><p><a href="${href}" target="_top">Open it again</a> to continue.</p>` +
      `<script>try{if(window.top!==window&&window.top.location.origin===location.origin)window.top.location.replace(location.href)}catch(e){}</script>`
    : `<h1>This page is protected</h1><p><a href="${href}" target="_blank" rel="noopener">Open it in a new tab</a> to continue.</p>`;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Protected artifact</title><style>body{margin:0;background:#f6f8f8;color:#1b2429;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:460px;margin:14vh auto;padding:0 24px}h1{font-size:20px;margin:0 0 8px}a{color:#0c585b;font-weight:600}</style></head><body><main>${body}</main></body></html>`,
    {
      status: 401,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

// An error page that has to appear inside the frame (a link in the artifact
// to a page that is not there). System pages refuse framing; this one allows
// its own origin, and its links leave the frame.
export async function frameableErrorPage(page: Response): Promise<Response> {
  const headers = new Headers(page.headers);
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Content-Security-Policy", "frame-ancestors 'self'");
  const html = (await page.text()).replace(
    /<head\b[^>]*>/i,
    (head) => `${head}<base target="_top">`,
  );
  return new Response(html, {
    status: page.status,
    statusText: page.statusText,
    headers,
  });
}
