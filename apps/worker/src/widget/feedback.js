/*
 * Artifact Use — feedback collector widget (light-DOM build).
 *
 * Authored readable; minified at build time into feedback.generated.ts by
 * scripts/build-feedback-widget.mjs (wired through wrangler [build]).
 *
 * Runtime config is read from window.__AU_FEEDBACK__ (set by injectWidget):
 *   { artifactKey: string, abuseUrl?: string }
 *
 * Phase 1 scope:
 *   - Non-destructive close (minimize only; never removes the launcher).
 *   - Launcher unresolved-count badge.
 *   - List-first layout; composer collapsed behind "+ New comment".
 *   - "This page / All pages" scope + "Hide resolved" toggle.
 *   - Page breadcrumb per comment + cross-page navigation (no silent no-op).
 *   - Select-element mode affordance (banner, crosshair, Esc) + safe labelFor.
 *
 * Phase 2 (landed): mounts in an open Shadow DOM host promoted to the top layer
 * via the Popover API (beats artifact z-index / overlays / fullscreen; a foreign
 * modal <dialog> intentionally still wins). Target-resolution ladder: other-page
 * navigate, found+visible scroll+pulse, off-screen scroll, hidden reveal/ghost,
 * missing ghost-at-rect — never a silent no-op.
 *
 * Phase 3 (landed): richer multi-anchor capture (id/selector/text/role) with
 * id->selector->text resolution; page_path + version_id persisted (migration
 * 0002) so untargeted comments scope by page and drift is detectable; Re-anchor
 * action (PATCH target) for stale anchors.
 *
 * Phase 4 (landed): mobile bottom-sheet layout (dvh, drag handle); a11y
 * (role=dialog/list, Esc-to-close, focus on open / return on close, Tab trap,
 * prefers-reduced-motion); persistent numbered pins for all on-page comments.
 *
 * Phase 5 (landed): the comment -> agent loop. Target v3 captures element
 * context (tag, caption/alt, media src, nearest heading, sibling index,
 * viewport, page title) so a bare "div" on an image grid reads as
 * "image: hero-loop-v2.mp4 under 'Option B'"; every comment reaches the
 * publishing agent (no send step); agent-written comments carry "via agent"; a
 * presence line says when an agent last checked the page; while open, the
 * panel long-polls /_au/comments so replies land without a reload.
 *
 * Versions (landed): publishers see a collapsed "Versions" line under the
 * presence line (which version this is, how many exist) that expands into the
 * history — each version with the agent's change note, what its publish
 * changed in files and its thread counts,
 * opening at its own URL. Viewers never see it: /_au/versions answers only the
 * publishing workspace, and prior-version URLs send everyone else to current.
 *
 * Share (landed): publishers get a "Share" pill beside the launcher and in the
 * panel header. It opens the share sheet on the trusted admin origin in a
 * small window of its own. Sharing never happens in this page: the widget
 * shares a JS realm with the artifact, so it holds a link to the sheet and
 * nothing else — no share links, no gate controls, no list of who was invited.
 * Viewers never see it.
 *
 * Bar and dock (landed): this one file plays three parts, chosen at startup.
 *   host  the shell around a framed artifact (server-rendered, see shell.ts):
 *         fills the bar above the page and the comments column beside it.
 *   page  the artifact inside that frame: draws only what has to sit on the
 *         artifact itself (the marker, pins, the element picker) and takes
 *         its orders from the host over postMessage.
 *   dock  the artifact is the whole tab (an artifact set to `dock`, an embed
 *         elsewhere, an old browser): one floating control that can be moved
 *         to another corner or tucked to the edge, plus the floating panel.
 * Everything that touches the artifact's document is the "page layer" below;
 * the panel never reaches into the page except through toPage()/uiEvent(),
 * so the same code works when page and panel are in different documents.
 */
(function () {
  if (window.__artifactUseWidget) return;

  var CFG = window.__AU_FEEDBACK__ || {};
  var artifactKey = CFG.artifactKey || "";
  if (!artifactKey) return;
  // Keep in step with FRAME_NAME in shell.ts.
  var FRAME_NAME = "au-artifact";
  var MODE =
    CFG.mode === "host"
      ? "host"
      : window.parent !== window && window.name === FRAME_NAME
        ? "page"
        : "dock";
  // A page framed by another page of the same artifact leaves the controls
  // to the outer one.
  if (MODE === "dock" && window.parent !== window) {
    try {
      if (window.parent.__artifactUseWidget) return;
    } catch (e) {}
  }
  window.__artifactUseWidget = true;

  var versionId = CFG.versionId || "";
  var abuseUrl = String(CFG.abuseUrl || "");
  // Present only for a signed-in member of the artifact's workspace.
  var shareUrl = String(CFG.shareUrl || "");
  var adminUrl = String(CFG.adminUrl || "");
  // The site's front page, for "Publish your own artifact". Only an https
  // address is ever turned into a link.
  var siteUrl = /^https:\/\/[^\s"'<>]+$/.test(String(CFG.siteUrl || ""))
    ? String(CFG.siteUrl).replace(/\/+$/, "") + "/"
    : "";
  // The reader chose "Hide the bar" on an artifact that has one.
  var barHidden = CFG.barHidden === true;
  // The artifact's own path prefix (/go/<key>/); links that leave it leave
  // the frame too.
  var basePath = String(CFG.basePath || "");
  // The two ends of the host/page conversation. One origin today; the
  // protocol does not assume it.
  var shellOrigin = String(CFG.shellOrigin || location.origin);
  var frameOrigin = String(CFG.frameOrigin || location.origin);

  // ---- state ----
  var target = null; // element chosen for a NEW comment
  var active = null; // anchor currently highlighted by the marker
  var selecting = false;
  var reanchorFor = null; // comment being re-anchored, if any
  var scope = "page"; // "page" | "all"
  var hideResolved = true;
  var pinsOn = false; // show numbered pins for all on-page comments
  var pinEls = [];
  var allComments = [];
  // host only: the page showing in the frame, whether its copy of the widget
  // has answered, and what it last said about each comment's anchor.
  var framePath = location.pathname;
  var pageReady = false;
  var health = {};
  var pendingFocus = null; // comment to locate once the frame is on its page

  // One key per page, matching the server's page_path rule: no trailing
  // index.html, no trailing slash (`/go/x/`, `/go/x/index.html`, `/go/x`).
  function strip(p) {
    return String(p || "")
      .replace(/\/index\.html?$/i, "/")
      .replace(/\/+$/, "");
  }
  function samePath(a, b) {
    return strip(a) === strip(b);
  }
  function currentPath() {
    return MODE === "host" ? framePath : location.pathname;
  }
  // A canonical path is navigable again once a directory gets its slash back.
  function navPath(p) {
    var s = strip(p);
    var last = s.split("/").pop() || "";
    return last.indexOf(".") < 0 ? s + "/" : s;
  }
  // Is a stored page path actually within THIS artifact? The panel navigates
  // to it when a comment is clicked, and the value came from whoever wrote
  // the comment: it must be a plain path under this artifact and nothing
  // else. Never a URL with a scheme (`javascript:` would run as this page),
  // never `//host` or `/\host` (another site), never a stray "/" (the site
  // homepage).
  function withinArtifact(p) {
    var s = strip(p);
    if (s.charAt(0) !== "/" || s.charAt(1) === "/" || s.indexOf("\\") >= 0)
      return false;
    if (basePath) {
      var root = basePath.replace(/\/+$/, "");
      return s === root || s.indexOf(root + "/") === 0;
    }
    return (
      s.indexOf("/" + artifactKey + "/") >= 0 ||
      s.slice(-("/" + artifactKey).length) === "/" + artifactKey
    );
  }
  function pageLabel(path) {
    if (!path) return "";
    var parts = strip(path).split("/").filter(Boolean);
    var last = parts[parts.length - 1] || "";
    if (!last || last === artifactKey) return "Home";
    return last.replace(/\.html?$/i, "");
  }

  // ---- elements ----
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  // Panel-scoped querySelector (panel is assigned below; every caller runs
  // after that). Keeps the many one-off panel lookups terse.
  function $(s) {
    return panel.querySelector(s);
  }
  // Inline icons: constant strings, never page or server text.
  var ICON = {
    comment:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7.2L4.5 13.2V11A1.5 1.5 0 0 1 3 9.5z"/></svg>',
    share:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 10V2.6M5.4 5.1 8 2.5l2.6 2.6M3.5 8.8v3.7h9V8.8"/></svg>',
    agent:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2l1.2 3.6L12.8 7 9.2 8.2 8 11.8 6.8 8.2 3.2 7l3.6-1.2zM12.6 11.2l.4 1.2 1.2.4-1.2.4-.4 1.2-.4-1.2-1.2-.4 1.2-.4z"/></svg>',
    more: '<svg viewBox="0 0 16 16" aria-hidden="true"><g fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.1"/><circle cx="8" cy="8" r="1.1"/><circle cx="12.5" cy="8" r="1.1"/></g></svg>',
    grip: '<svg viewBox="0 0 8 16" aria-hidden="true"><g fill="currentColor" stroke="none"><circle cx="2" cy="4" r="1"/><circle cx="6" cy="4" r="1"/><circle cx="2" cy="8" r="1"/><circle cx="6" cy="8" r="1"/><circle cx="2" cy="12" r="1"/><circle cx="6" cy="12" r="1"/></g></svg>',
    back: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    lock: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7.5h7v5h-7zM6 7.5V5.6a2 2 0 0 1 4 0v1.9"/></svg>',
    brand:
      '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="1" y="1" width="18" height="18" rx="5" fill="#0c585b" stroke="none"/><path d="M5.5 8.2h5.2M5.5 11.8h8.4" stroke="#fff" stroke-width="1.8"/><circle cx="13.6" cy="8.2" r="1.7" fill="#f3a712" stroke="none"/></svg>',
  };
  function icon(name) {
    var s = el("span", "au-ic");
    s.innerHTML = ICON[name];
    return s;
  }
  // One control with an icon and a label; the label can be hidden by CSS and
  // the name still reaches assistive technology.
  function control(tag, cls, iconName, label) {
    var n = el(tag, "au-cbtn " + cls);
    if (tag === "button") n.type = "button";
    n.appendChild(icon(iconName));
    n.appendChild(el("span", "au-cbtn-label", label));
    n.setAttribute("aria-label", label);
    n.dataset.auWidget = "1";
    return n;
  }

  // The page layer's overlays. Created in every mode, mounted only where the
  // artifact's document is (dock and page).
  var mark = el("div", "au-mark", "");
  var hover = el("div", "au-hover", "");
  var hoverTip = el("div", "au-hover-tip", "");
  var ghost = el("div", "au-ghost", "");
  var ghostLabel = el("span", "au-ghost-label", "");
  ghost.appendChild(ghostLabel);
  [mark, hover, hoverTip, ghost].forEach(function (n) {
    n.dataset.auWidget = "1";
  });

  var css = document.createElement("style");
  css.textContent = STYLES();

  // Where the widget's own nodes live: a shadow root on the artifact's page
  // (its CSS cannot reach in, ours cannot leak out), or plain nodes in the
  // shell, which is our own document.
  var host = null;
  var root = null;
  if (MODE === "host") {
    document.head.appendChild(css);
    root = el("div", "au-root au-layer");
    root.dataset.auWidget = "1";
    document.body.appendChild(root);
  } else {
    host = document.createElement("div");
    host.id = "au-host";
    host.dataset.auWidget = "1";
    root = host.attachShadow({ mode: "open" });
    root.appendChild(css);
    root.appendChild(mark);
    root.appendChild(hover);
    root.appendChild(hoverTip);
    root.appendChild(ghost);
    document.documentElement.appendChild(host);
    // Crosshair during select mode must style the page (light DOM), so this
    // one rule lives outside the shadow tree.
    var lightCss = document.createElement("style");
    lightCss.dataset.auWidget = "1";
    lightCss.textContent =
      "html.au-selecting,html.au-selecting *{cursor:crosshair!important}" +
      "html.au-dragging,html.au-dragging *{user-select:none!important}";
    document.documentElement.appendChild(lightCss);
    addEventListener("scroll", onViewport, true);
    addEventListener("resize", onViewport);
  }

  // Inside the frame there is no panel to build: answer the host and stop.
  if (MODE === "page") {
    runPageAgent();
    return;
  }

  // ---- the controls: one set, worn as a bar (host) or a dock ----
  // `btn` is the Comments control; it carries the open-thread count.
  var btn = control("button", "au-cbtn-comments", "comment", "Comments");
  var badge = el("span", "au-badge", "");
  badge.style.display = "none";
  btn.appendChild(badge);
  btn.setAttribute("aria-expanded", "false");
  var agentBtn = control(
    "button",
    "au-cbtn-agent",
    "agent",
    "Hand to your agent",
  );
  var moreBtn = control("button", "au-cbtn-more is-icon", "more", "More");
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.setAttribute("aria-expanded", "false");
  var controls = el("div", "au-controls");
  controls.appendChild(btn);
  controls.appendChild(agentBtn);
  controls.appendChild(moreBtn);
  var menu = el("div", "au-menu", "");
  menu.setAttribute("role", "menu");

  var panel = el("aside", "au-panel", "");
  var banner = el("div", "au-banner", "");
  [panel, banner, menu, controls].forEach(function (n) {
    n.dataset.auWidget = "1";
  });

  panel.innerHTML =
    '<div class="au-head" data-head><span class="au-title">Comments</span>' +
    '<div class="au-tools"><button class="au-icon" data-min title="Close comments" aria-label="Close comments">✕</button></div></div>' +
    '<div class="au-toolbar">' +
    '<div class="au-scope" role="tablist">' +
    '<button class="au-seg is-on" data-scope="page">This page</button>' +
    '<button class="au-seg" data-scope="all">All pages</button>' +
    "</div>" +
    '<div class="au-checks"><label class="au-check"><input type="checkbox" data-hide-resolved checked> Hide resolved</label>' +
    '<label class="au-check"><input type="checkbox" data-pins> Pins</label></div>' +
    "</div>" +
    '<div class="au-presence" data-presence hidden></div>' +
    '<div class="au-privacy" data-privacy hidden></div>' +
    '<div class="au-versions" data-versions hidden></div>' +
    '<div class="au-loadbar" data-loadbar></div>' +
    '<div class="au-list" data-list></div>' +
    '<button class="au-new" data-new>+ New comment</button>' +
    '<div class="au-composer" data-composer>' +
    '<div class="au-selectbar" data-selectbar>Selecting — click any element on the page</div>' +
    '<div class="au-targetrow" data-target></div>' +
    '<textarea class="au-text" data-body placeholder="Leave a comment" maxlength="2000"></textarea>' +
    '<div class="au-composer-actions au-main-actions"><button class="au-send" data-send aria-keyshortcuts="Control+Enter Meta+Enter" title="Post comment (Ctrl+Enter or ⌘+Enter)">Post comment</button>' +
    '<button class="au-action" data-select aria-pressed="false">⌖ Select element</button>' +
    '<button class="au-link" data-cancel-new>Cancel</button></div>' +
    '<div class="au-as" data-as hidden></div>' +
    '<div class="au-emailgate" data-emailgate>' +
    '<p class="au-emailgate-copy">Add your email to post (one time — it attributes your comments).</p>' +
    '<input type="email" class="au-emailinput" data-email placeholder="you@example.com" autocomplete="email">' +
    '<div class="au-composer-actions"><button class="au-send" data-email-submit>Add email &amp; post</button>' +
    '<button class="au-link" data-email-cancel>Cancel</button></div>' +
    "</div>" +
    "</div>" +
    '<div class="au-abusebox" data-abusebox>' +
    "<strong>Report abuse</strong>" +
    '<p class="au-abuse-line">Email <a class="au-abuse-mail" data-abuse-mail></a> with this artifact’s link and what’s wrong.</p>' +
    '<div class="au-composer-actions"><button class="au-send" data-abuse-copyaddr>Copy address</button>' +
    '<button class="au-link" data-abuse-close>Close</button></div>' +
    "</div>" +
    '<div class="au-foot"><a class="au-own" data-own target="_blank" rel="noopener noreferrer" hidden>Publish your own artifact</a>' +
    '<a class="au-report" data-report-abuse>Report abuse</a></div>' +
    '<div class="au-agent" data-agent-panel>' +
    '<div class="au-agent-head"><strong>Hand to your agent</strong>' +
    '<button class="au-link" data-agent-close>Back to comments</button></div>' +
    '<p class="au-muted">Copy this into your AI agent (Claude, Codex, ChatGPT). It can explore this artifact and leave comments over the API — no account needed.</p>' +
    '<textarea class="au-text au-agent-prompt" data-agent-prompt readonly></textarea>' +
    '<div class="au-composer-actions"><button class="au-send" data-agent-copy>Copy prompt</button>' +
    '<button class="au-link" data-agent-copylink>Copy share link</button></div>' +
    "</div>";

  // The floating banner survives only for the re-anchor flow (started from the
  // list, no composer open); compose-time selection announces inside the panel.
  banner.innerHTML =
    '<span class="au-banner-text">Click the new location for this comment</span>' +
    '<button class="au-banner-cancel" data-cancel-select>Esc to cancel</button>';

  // A bare mailto: looks broken on machines without a mail client (the click
  // "does nothing"). The footer link therefore opens an in-panel block with
  // the address in copyable text; the mailto stays as a secondary path.
  var reportAbuse = $("[data-report-abuse]");
  // Readers see where this came from and that they can do the same. The
  // people who published it do not need telling.
  var ownLink = $("[data-own]");
  if (siteUrl && !shareUrl) {
    ownLink.href = siteUrl;
    ownLink.hidden = false;
  }
  if (abuseUrl.indexOf("mailto:") === 0) {
    var abuseAddr = abuseUrl.slice(7).split("?")[0];
    var abuseMail = $("[data-abuse-mail]");
    abuseMail.href = abuseUrl;
    abuseMail.textContent = abuseAddr;
    reportAbuse.href = abuseUrl;
    reportAbuse.onclick = function (e) {
      e.preventDefault();
      $("[data-abusebox]").classList.toggle("is-on");
    };
    $("[data-abuse-close]").onclick = function () {
      $("[data-abusebox]").classList.remove("is-on");
    };
    $("[data-abuse-copyaddr]").onclick = function () {
      copyText(abuseAddr);
    };
  } else {
    reportAbuse.parentNode.hidden = true;
    $("[data-abusebox]").hidden = true;
  }

  // ---- accessibility roles ----
  // Beside the page it is a region of the shell; floating it is a dialog.
  panel.setAttribute("role", MODE === "host" ? "complementary" : "dialog");
  panel.setAttribute("aria-label", "Comments");
  if (MODE !== "host") panel.setAttribute("aria-modal", "false");
  panel.setAttribute("tabindex", "-1");
  $("[data-list]").setAttribute("role", "list");
  function reduceMotion() {
    return matchMedia("(prefers-reduced-motion:reduce)").matches;
  }
  function smoothScroll() {
    return reduceMotion() ? "auto" : "smooth";
  }

  // ---- target anchoring ----
  function insideWidget(n) {
    return n && n.closest && n.closest("[data-au-widget]");
  }
  function selectorFor(e) {
    if (e.id && document.querySelectorAll("#" + CSS.escape(e.id)).length === 1)
      return "#" + CSS.escape(e.id);
    var a = [];
    for (; e && e.nodeType === 1 && e !== document.body; e = e.parentElement) {
      var n = e.localName,
        i = 1,
        p = e;
      while ((p = p.previousElementSibling)) if (p.localName === n) i++;
      a.unshift(n + ":nth-of-type(" + i + ")");
    }
    return a.length ? "body>" + a.join(">") : "body";
  }
  function clean(s) {
    return String(s || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
  }
  // Safe label: never dump descendant <style>/<script> text. Prefer
  // accessible names, then this element's own immediate text nodes only.
  function labelFor(e) {
    var aria = e.getAttribute && e.getAttribute("aria-label");
    if (aria) return clean(aria);
    if (e.alt) return clean(e.alt);
    if (e.title) return clean(e.title);
    var t = immediateText(e);
    if (t) return t;
    return clean(
      (e.getAttribute && e.getAttribute("name")) || e.localName || "element",
    );
  }
  function immediateText(e) {
    var s = "";
    for (var i = 0; i < e.childNodes.length; i++)
      if (e.childNodes[i].nodeType === 3) s += e.childNodes[i].textContent;
    return clean(s);
  }
  // Capture several anchors, most stable first, so the target survives edits.
  function anchorsFor(e) {
    var a = [];
    if (e.id) a.push({ type: "id", value: e.id });
    a.push({ type: "selector", value: selectorFor(e) });
    var txt = immediateText(e);
    if (txt) a.push({ type: "text", value: txt });
    var aria = e.getAttribute && e.getAttribute("aria-label");
    var role = e.getAttribute && e.getAttribute("role");
    if (aria || role)
      a.push({ type: "role", value: role || e.localName, name: aria || txt });
    return a;
  }
  function targetFrom(e) {
    var r = e.getBoundingClientRect();
    var ctx = contextFor(e, document, window);
    var t = {
      selector: selectorFor(e),
      label: labelFor(e),
      text: immediateText(e),
      path: currentPath(),
      version_id: versionId,
      anchors: anchorsFor(e),
      rect: {
        x: Math.round(r.left + scrollX),
        y: Math.round(r.top + scrollY),
        w: Math.round(r.width),
        h: Math.round(r.height),
      },
    };
    for (var k in ctx) if (ctx[k] !== undefined && ctx[k] !== "") t[k] = ctx[k];
    return t;
  }

  // ---- target context (v3) ----
  // [au-target-context:start]
  // Element context captured with every anchor, so a bare "div" on an image
  // grid or a "line" in an SVG chart reads as "image: hero-loop-v2.mp4 under
  // 'Option B'" instead of its tag name. Self-contained (only the element and
  // the doc/win it is handed) so it can be unit-tested outside a browser.
  function ctxClean(s, max) {
    return String(s || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max || 160);
  }
  function ctxAttr(e, name) {
    return e && e.getAttribute ? e.getAttribute(name) || "" : "";
  }
  function ctxClosest(e, sel) {
    try {
      return e && e.closest ? e.closest(sel) : null;
    } catch (x) {
      return null;
    }
  }
  function ctxQuery(e, sel) {
    try {
      return e && e.querySelector ? e.querySelector(sel) : null;
    } catch (x) {
      return null;
    }
  }
  function ctxBasename(url) {
    var s = String(url || "");
    if (!s || s.indexOf("data:") === 0 || s.indexOf("blob:") === 0) return "";
    s = s.split("#")[0].split("?")[0];
    var last = s.split("/").filter(Boolean).pop() || "";
    try {
      last = decodeURIComponent(last);
    } catch (x) {}
    return ctxClean(last, 120);
  }
  // The element itself when it is media, else the first media it wraps (a
  // grid cell around an <img>, a card around a <video>).
  function ctxMediaOf(e) {
    var tag = String(e.localName || "").toLowerCase();
    if (tag === "img" || tag === "video" || tag === "audio" || tag === "iframe")
      return e;
    return ctxQuery(e, "img,video,audio,iframe");
  }
  function ctxSrc(e) {
    var m = ctxMediaOf(e);
    if (!m) return "";
    var raw = m.currentSrc || ctxAttr(m, "src") || "";
    if (!raw) {
      var source = ctxQuery(m, "source");
      raw = source ? ctxAttr(source, "src") : "";
    }
    if (!raw) raw = ctxAttr(m, "poster");
    return ctxBasename(raw);
  }
  // Nearest human caption: alt, aria-label, title, the <figcaption> of the
  // enclosing <figure>, an SVG <title>, or a labelled ancestor.
  function ctxCaption(e) {
    var m = ctxMediaOf(e);
    var alt = ctxAttr(e, "alt") || (m ? ctxAttr(m, "alt") : "");
    if (alt) return ctxClean(alt, 200);
    var aria = ctxAttr(e, "aria-label");
    if (aria) return ctxClean(aria, 200);
    var title = ctxAttr(e, "title") || (m ? ctxAttr(m, "title") : "");
    if (title) return ctxClean(title, 200);
    var fig = ctxClosest(e, "figure");
    var cap = fig ? ctxQuery(fig, "figcaption") : null;
    if (cap && cap.textContent) return ctxClean(cap.textContent, 200);
    var svg = ctxClosest(e, "svg");
    var svgTitle = svg ? ctxQuery(svg, "title") : null;
    if (svgTitle && svgTitle.textContent)
      return ctxClean(svgTitle.textContent, 200);
    var labelled = ctxClosest(e, "[aria-label]");
    if (labelled && labelled !== e)
      return ctxClean(ctxAttr(labelled, "aria-label"), 200);
    return "";
  }
  // The heading the element sits under: its own h1-h3 if it is one, else the
  // last h1-h3 that precedes it in document order.
  function ctxHeading(e, doc) {
    var own = ctxClosest(e, "h1,h2,h3");
    if (own && own.textContent) return ctxClean(own.textContent, 120);
    var heads =
      doc && doc.querySelectorAll ? doc.querySelectorAll("h1,h2,h3") : [];
    var best = null;
    for (var i = 0; i < heads.length && i < 2000; i++) {
      // 4 = DOCUMENT_POSITION_FOLLOWING: the element comes after this heading.
      if (heads[i].compareDocumentPosition(e) & 4) best = heads[i];
      else break;
    }
    return best && best.textContent ? ctxClean(best.textContent, 120) : "";
  }
  function ctxIndex(e) {
    var n = 1,
      tag = e.localName;
    for (var p = e.previousElementSibling; p; p = p.previousElementSibling)
      if (p.localName === tag) n++;
    return n;
  }
  function contextFor(e, doc, win) {
    var out = { tag: String(e.localName || "").toLowerCase() };
    var caption = ctxCaption(e);
    if (caption) out.caption = caption;
    var src = ctxSrc(e);
    if (src) out.src = src;
    var heading = ctxHeading(e, doc);
    if (heading) out.heading = heading;
    out.index = ctxIndex(e);
    var title = doc && doc.title ? ctxClean(doc.title, 160) : "";
    if (title) out.page_title = title;
    if (win)
      out.viewport = {
        w: win.innerWidth || 0,
        h: win.innerHeight || 0,
        dpr: win.devicePixelRatio || 1,
      };
    return out;
  }
  var CTX_KIND = {
    img: "image",
    picture: "image",
    video: "video",
    audio: "audio",
    svg: "chart",
    canvas: "chart",
    path: "chart",
    g: "chart",
    rect: "chart",
    circle: "chart",
    line: "chart",
    polyline: "chart",
    polygon: "chart",
    text: "chart",
    ellipse: "chart",
    use: "chart",
    iframe: "embed",
    table: "table",
    figure: "figure",
  };
  // Labels that only name a tag carry no information of their own.
  var CTX_BARE =
    /^(div|span|section|article|main|aside|nav|header|footer|li|ul|ol|p|a|element|figure|img|picture|svg|canvas|video|audio|path|g|rect|circle|line|polyline|polygon|text|ellipse|use|iframe|table|tr|td|th|tbody|thead)$/;
  function ctxKind(t) {
    var tag = String(t.tag || "").toLowerCase();
    if (CTX_KIND[tag]) return CTX_KIND[tag];
    var src = String(t.src || "").toLowerCase();
    if (/\.(mp4|webm|mov|m4v)$/.test(src)) return "video";
    if (/\.(png|jpe?g|gif|webp|avif|svg|bmp)$/.test(src)) return "image";
    return "";
  }
  // Human line for a stored target (v2 or v3): what it is, what it shows,
  // and the heading it sits under when that adds anything.
  function describeTarget(t) {
    if (!t) return "";
    var label = ctxClean(t.label, 120);
    var tag = String(t.tag || "").toLowerCase();
    var kind = ctxKind(t);
    var name = ctxClean(t.caption, 120) || ctxClean(t.src, 120);
    var bare = !label || label === tag || CTX_BARE.test(label.toLowerCase());
    var main;
    if (kind && name) main = kind + ": " + name;
    else if (name) main = name;
    else if (kind && bare) main = kind + (t.index > 1 ? " #" + t.index : "");
    else main = label || tag || "element";
    var heading = ctxClean(t.heading, 80);
    if (heading && (bare || kind || name) && heading !== main)
      main += " under ‘" + heading + "’";
    return main;
  }
  // [au-target-context:end]
  function findByText(txt) {
    if (!txt) return null;
    var want = clean(txt);
    var nodes = document.body.querySelectorAll(
      "button,a,summary,label,h1,h2,h3,h4,h5,th,td,p,li,span,div,[role]",
    );
    for (var i = 0; i < nodes.length && i < 4000; i++)
      if (immediateText(nodes[i]) === want) return nodes[i];
    return null;
  }
  function resolveAnchor(a) {
    try {
      if (a.type === "id") return document.getElementById(a.value);
      if (a.type === "selector") return document.querySelector(a.value);
      if (a.type === "text") return findByText(a.value);
    } catch (e) {}
    return null;
  }
  // Resolve a stored target through its anchors (id -> selector -> text).
  function find(t) {
    if (!t) return null;
    var anchors =
      t.anchors && t.anchors.length
        ? t.anchors
        : t.selector
          ? [{ type: "selector", value: t.selector }]
          : [];
    for (var i = 0; i < anchors.length; i++) {
      var el2 = resolveAnchor(anchors[i]);
      if (el2) return el2;
    }
    return null;
  }

  // ---- marker ----
  function setBox(box, e) {
    var r = e.getBoundingClientRect();
    var v =
      r.width > 0 &&
      r.height > 0 &&
      r.bottom > 0 &&
      r.right > 0 &&
      r.top < innerHeight &&
      r.left < innerWidth;
    if (!v) {
      box.style.display = "none";
      return;
    }
    box.style.display = "block";
    box.style.left = Math.max(0, r.left) + "px";
    box.style.top = Math.max(0, r.top) + "px";
    box.style.width = r.width + "px";
    box.style.height = r.height + "px";
  }
  // ---- page layer ----
  // Everything from here to pageCommand() touches the artifact's document
  // and runs where that document is (dock and page modes). Its state is its
  // own: what to outline, whether the picker is armed, which pins to draw.
  var markT = null;
  var picking = false;
  function update() {
    var e = find(markT);
    if (e) setBox(mark, e);
    else mark.style.display = "none";
  }
  function pulse() {
    mark.classList.remove("au-pulse");
    void mark.offsetWidth;
    mark.classList.add("au-pulse");
  }

  // ---- composer ----
  function renderTarget() {
    var box = $("[data-target]");
    box.innerHTML = "";
    // While selecting, the selectbar owns this space.
    box.style.display = selecting && !reanchorFor ? "none" : "";
    if (target) {
      box.classList.remove("is-empty");
      box.removeAttribute("role");
      box.removeAttribute("tabindex");
      var pill = el("span", "au-tpill");
      pill.appendChild(
        el("span", "au-tpill-label", "⌖ " + describeTarget(target)),
      );
      var x = el("button", "au-tpill-x", "✕");
      x.type = "button";
      x.title = "Remove target";
      x.setAttribute("aria-label", "Remove target");
      x.onclick = function (e) {
        e.stopPropagation();
        clearTarget();
      };
      pill.appendChild(x);
      box.appendChild(pill);
    } else {
      // Empty state: one muted line that doubles as a pick affordance.
      box.classList.add("is-empty");
      box.setAttribute("role", "button");
      box.setAttribute("tabindex", "0");
      box.appendChild(
        el("span", "au-muted", "No element — commenting on the whole page"),
      );
    }
    markSync();
  }
  // The outline follows whatever was pointed at last: a located comment, or
  // the element picked for the comment being written.
  function markSync() {
    toPage("mark", { target: active || target });
  }
  function focusBody() {
    var t = $("[data-body]");
    if (!t) return;
    setTimeout(function () {
      autoSizeTextarea(t);
      try {
        t.focus({ preventScroll: true });
      } catch (e) {
        t.focus();
      }
    }, 0);
  }
  function autoSizeTextarea(area) {
    if (!area) return;
    area.style.height = "auto";
    var style = getComputedStyle(area),
      min = parseFloat(style.minHeight) || 0,
      max = parseFloat(style.maxHeight) || Math.max(min, 240),
      borders =
        (parseFloat(style.borderTopWidth) || 0) +
        (parseFloat(style.borderBottomWidth) || 0),
      full = area.scrollHeight + borders,
      height = Math.min(Math.max(full, min), max);
    area.style.height = height + "px";
    area.style.overflowY = full > max + 1 ? "auto" : "hidden";
  }
  function bindAutoSizeTextarea(area) {
    if (!area) return;
    area.addEventListener("input", () => autoSizeTextarea(area));
    autoSizeTextarea(area);
  }
  function beginPostTransition(t, send) {
    var composer = $("[data-composer]"),
      selectButton = $("[data-select]"),
      cancelButton = $("[data-cancel-new]");
    if (selecting && !reanchorFor) endSelect();
    composer.classList.add("is-posting");
    composer.setAttribute("aria-busy", "true");
    t.readOnly = true;
    send.disabled = true;
    selectButton.disabled = true;
    cancelButton.disabled = true;
    send.textContent = "Posting…";
    setTimeout(function () {
      t.value = "";
      autoSizeTextarea(t);
      composer.classList.remove("is-posting");
      composer.removeAttribute("aria-busy");
      send.textContent = "Post comment";
      send.disabled = false;
      selectButton.disabled = false;
      cancelButton.disabled = false;
      clearTarget();
      // A fast 401 may already have moved the outbox into the email step.
      // Keep that sequential form in control instead of re-arming selection.
      if (composer.classList.contains("is-email")) {
        t.readOnly = true;
        return;
      }
      t.readOnly = false;
      if (panel.classList.contains("is-open")) {
        armSelect();
        focusBody();
      }
    }, 300);
  }
  function clearTarget() {
    target = null;
    active = null;
    renderTarget();
  }
  function openComposer(open) {
    $("[data-composer]").classList.toggle("is-open", open !== false);
    $("[data-new]").style.display = open === false ? "" : "none";
    if (open !== false) {
      closeReplyBoxes();
      focusBody();
      if (!me) loadMe();
    }
  }

  // ---- display name ----
  // "Commenting as <name>": the name the viewer set, else their email's
  // prefix. "Change" shows only for identities that proved their email.
  var me = null;
  function loadMe() {
    return fetch(
      "/_au/profile?artifact_key=" + encodeURIComponent(artifactKey),
      { cache: "no-store" },
    )
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        me = j;
        renderAs();
      })
      .catch(function () {});
  }
  function renderAs() {
    var box = $("[data-as]");
    box.innerHTML = "";
    $("[data-composer]").classList.remove("is-naming");
    if (!me || !me.name) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.appendChild(document.createTextNode("Commenting as "));
    box.appendChild(el("strong", "au-as-name", me.name));
    if (!me.can_edit) return;
    var change = el("button", "au-link au-as-change", "Change");
    change.type = "button";
    change.onclick = editName;
    box.appendChild(el("span", "au-dot", "·"));
    box.appendChild(change);
  }
  function editName() {
    var box = $("[data-as]");
    box.innerHTML = "";
    // One set of actions at a time: the composer's wait for the name.
    $("[data-composer]").classList.add("is-naming");
    var row = el("div", "au-as-edit"),
      input = el("input", "au-nameinput"),
      save = el("button", "au-send", "Save"),
      cancel = el("button", "au-link", "Cancel"),
      note = el("div", "au-as-note");
    input.type = "text";
    input.maxLength = 60;
    input.value = me.custom ? me.name : "";
    input.placeholder = me.default_name;
    input.setAttribute("aria-label", "Your name on comments");
    save.type = "button";
    cancel.type = "button";
    note.textContent = "Leave it empty to show " + me.default_name + ".";
    save.onclick = function () {
      withBusy(save, "Saving…", async function () {
        var r = await fetch("/_au/profile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            artifact_key: artifactKey,
            display_name: input.value,
          }),
        });
        var j = await r.json().catch(function () {
          return {};
        });
        if (!r.ok) {
          note.textContent =
            (j.error && j.error.message) || "Couldn't save your name.";
          note.classList.add("is-error");
          return;
        }
        me = j;
        renderAs();
        load();
      });
    };
    cancel.onclick = renderAs;
    input.onkeydown = function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        save.click();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        renderAs();
      }
    };
    row.appendChild(input);
    row.appendChild(save);
    row.appendChild(cancel);
    box.appendChild(row);
    box.appendChild(note);
    input.focus();
  }
  function closeReplyBoxes() {
    panel.querySelectorAll(".au-replybox.is-open").forEach(function (box) {
      box.classList.remove("is-open");
    });
  }
  // Unsaved text anywhere in the panel? Blocks Esc-to-close so a stray Esc
  // can't destroy a draft.
  function hasDraft() {
    if ($("[data-body]").value.trim()) return true;
    var open = panel.querySelector(".au-replybox.is-open textarea");
    return !!(open && open.value.trim());
  }

  // ---- list ----
  function showMessage(text) {
    var list = $("[data-list]");
    list.innerHTML = "";
    list.appendChild(el("div", "au-empty au-muted", text));
  }
  function setBusy(on) {
    panel.classList.toggle("is-busy", !!on);
  }
  function showSkeleton() {
    var list = $("[data-list]");
    list.innerHTML = "";
    for (var i = 0; i < 4; i++) {
      var row = el("div", "au-skel");
      row.appendChild(el("div", "au-skel-line au-skel-meta"));
      row.appendChild(el("div", "au-skel-line au-skel-a"));
      row.appendChild(el("div", "au-skel-line au-skel-b"));
      list.appendChild(row);
    }
  }
  // Disable a button and show a transient label while an async action runs.
  async function withBusy(button, label, fn) {
    if (!button) return fn();
    var prev = button.textContent,
      wasDisabled = button.disabled;
    button.disabled = true;
    button.classList.add("is-busy");
    if (label) button.textContent = label;
    try {
      return await fn();
    } finally {
      button.disabled = wasDisabled;
      button.classList.remove("is-busy");
      button.textContent = prev;
    }
  }
  function refreshBadge() {
    var n = allComments.filter(function (c) {
      return !c.parent_comment_id && !c.resolved_at;
    }).length;
    if (n > 0) {
      badge.textContent = String(n);
      badge.style.display = "";
    } else {
      badge.style.display = "none";
    }
    tabBadge.textContent = badge.textContent;
    tabBadge.style.display = badge.style.display;
  }
  function visibleForScope(c) {
    if (scope === "all") return true;
    var t = parse(c.target_json);
    var p = (t && t.path) || c.page_path;
    // No page, or a stray path not within this artifact -> show on every page.
    if (!p || !withinArtifact(p)) return true;
    return samePath(p, currentPath());
  }
  async function load() {
    var open = panel.classList.contains("is-open");
    var hasItems = !!$("[data-list] .au-item");
    if (open && !hasItems) showSkeleton();
    setBusy(true);
    try {
      var r = await fetch(
        "/_au/comments?artifact_key=" + encodeURIComponent(artifactKey),
      );
      if (r.status === 401) {
        showMessage("Open through the access prompt to view comments.");
        return;
      }
      if (!r.ok) {
        showMessage("Could not load comments.");
        return;
      }
      var j = await r.json();
      allComments = j.comments || [];
      if (typeof j.next_since === "number") lastSince = j.next_since;
      refreshBadge();
      renderList(allComments);
      renderPins();
    } catch (e) {
      showMessage("Could not load comments.");
    } finally {
      setBusy(false);
    }
  }
  // ---- live updates while open ----
  // A held request (wait=25) instead of polling: the panel learns about the
  // agent's reply or a resolve the moment it lands. One loop per open panel,
  // paused while the tab is hidden, stopped on close or on a 401.
  var lastSince = null;
  var watchRun = 0;
  function watchOpen() {
    return panel.classList.contains("is-open") && !document.hidden;
  }
  async function watchLoop() {
    var run = ++watchRun;
    while (run === watchRun && watchOpen()) {
      if (lastSince === null) {
        await new Promise(function (r) {
          setTimeout(r, 1000);
        });
        continue;
      }
      var r;
      var started = Date.now();
      try {
        r = await fetch(
          "/_au/comments?artifact_key=" +
            encodeURIComponent(artifactKey) +
            "&since=" +
            encodeURIComponent(lastSince) +
            "&wait=25",
        );
      } catch (e) {
        r = null;
      }
      if (run !== watchRun) return;
      if (!r || r.status === 401 || r.status === 404 || r.status === 403)
        return;
      if (!r.ok) {
        await new Promise(function (x) {
          setTimeout(x, 15000);
        });
        continue;
      }
      var j = null;
      try {
        j = await r.json();
      } catch (e) {}
      // A server that does not speak the cursor (no next_since) cannot be
      // long-polled; stop rather than hammer it.
      if (!j || typeof j.next_since !== "number") return;
      lastSince = j.next_since;
      if (j.comments && j.comments.length) {
        await load();
        loadPresence();
      }
      // Floor between rounds: an early answer is normal once per new comment,
      // never a tight loop.
      var elapsed = Date.now() - started;
      if (elapsed < 2000)
        await new Promise(function (x) {
          setTimeout(x, 2000 - elapsed);
        });
    }
  }
  function startWatch() {
    if (watchOpen()) watchLoop();
  }
  function stopWatch() {
    watchRun++;
  }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) stopWatch();
    else if (panel.classList.contains("is-open")) {
      startWatch();
      loadPresence();
    }
  });
  function renderList(items) {
    var list = $("[data-list]");
    list.innerHTML = "";
    var roots = [],
      replies = {};
    items.forEach(function (c) {
      if (c.parent_comment_id) {
        var k = String(c.parent_comment_id);
        (replies[k] || (replies[k] = [])).push(c);
      } else roots.push(c);
    });
    roots = roots.filter(function (c) {
      if (hideResolved && c.resolved_at) return false;
      return visibleForScope(c);
    });
    roots.sort(function (a, b) {
      return Number(b.created_at || b.id) - Number(a.created_at || a.id);
    });
    // Unsent outbox items render inline: roots on top, replies in-thread.
    var pendingRoots = [],
      pendingReplies = {};
    outbox.forEach(function (p) {
      if (
        scope === "page" &&
        p.page_path &&
        !samePath(p.page_path, currentPath())
      )
        return;
      if (p.parent_id) {
        var pk = String(p.parent_id);
        (pendingReplies[pk] || (pendingReplies[pk] = [])).push(p);
      } else pendingRoots.push(p);
    });
    if (!roots.length && !pendingRoots.length) {
      showMessage(
        scope === "page" ? "No comments on this page yet." : "No comments yet.",
      );
      return;
    }
    for (var pi = pendingRoots.length - 1; pi >= 0; pi--)
      list.appendChild(pendingNode(pendingRoots[pi]));
    roots.forEach(function (c) {
      var item = el("div", "au-item" + (c.resolved_at ? " is-resolved" : ""));
      item.dataset.auId = c.id;
      if (activeId !== null && String(c.id) === String(activeId))
        item.classList.add("is-active");
      item.setAttribute("role", "listitem");
      item.appendChild(commentNode(c, false));
      item.appendChild(replyBox(c));
      var rs = replies[String(c.id)] || [];
      var pr = pendingReplies[String(c.id)] || [];
      if (rs.length || pr.length) {
        var wrap = el("div", "au-replies");
        rs.sort(function (a, b) {
          return Number(a.created_at || a.id) - Number(b.created_at || b.id);
        }).forEach(function (r) {
          wrap.appendChild(commentNode(r, true));
        });
        pr.forEach(function (p) {
          wrap.appendChild(pendingNode(p, true));
        });
        item.appendChild(wrap);
      }
      list.appendChild(item);
    });
  }
  function commentNode(c, isReply) {
    var wrap = el("div", isReply ? "au-reply" : "au-comment"),
      main = el("button", "au-comment-main"),
      meta = el("div", "au-meta"),
      body = el("div", "au-textline", c.body || ""),
      t = parse(c.target_json);
    main.type = "button";
    // location first, then who.
    var onThisPage = t && (!t.path || samePath(t.path, currentPath()));
    var missingHere = false;
    if (!isReply && t && t.path && !samePath(t.path, currentPath())) {
      var pg = el("span", "au-page", pageLabel(t.path));
      pg.title = "On another page";
      meta.appendChild(pg);
    } else if (!isReply && t && (t.selector || t.anchors) && onThisPage) {
      // Surface anchor health at render time so a stale target is not a surprise.
      var state = anchorHealth(c, t);
      if (state === "missing") {
        meta.appendChild(
          el("span", "au-chip au-anchor-missing", "⚠ not found"),
        );
        missingHere = true;
      } else if (state === "hidden")
        meta.appendChild(el("span", "au-chip au-anchor-hidden", "hidden"));
    }
    var described = t && !isReply ? describeTarget(t) : "";
    if (described) meta.appendChild(el("span", "au-target-label", described));
    if (meta.childNodes.length) meta.appendChild(el("span", "au-dot", "·"));
    var who = el(
      "span",
      "au-email",
      c.author_name || c.email || "Unknown viewer",
    );
    // Publishers see the address behind a name on hover.
    if (viewerRole === "publisher" && c.email && c.email !== who.textContent)
      who.title = c.email;
    meta.appendChild(who);
    if (c.author_role === "workspace")
      meta.appendChild(el("span", "au-chip au-chip-team", "Team"));
    // Honest authorship: comments written with a creator token or a
    // delegated agent token say so.
    if (c.author_kind === "agent")
      meta.appendChild(
        el(
          "span",
          "au-chip au-chip-agent",
          "via agent" + (c.agent_label ? " · " + c.agent_label : ""),
        ),
      );
    if (c.resolved_at && !isReply)
      meta.appendChild(el("span", "au-state", "Resolved"));
    main.appendChild(meta);
    main.appendChild(body);
    main.onclick = function () {
      focusComment(c);
    };
    wrap.appendChild(main);
    if (!isReply) {
      var actions = el("div", "au-comment-actions");
      if (t) {
        var locate = el("button", "au-link au-locate", "⌖ Locate");
        locate.type = "button";
        locate.title = "Jump to the element this comment is about";
        locate.onclick = function () {
          focusComment(c);
        };
        actions.appendChild(locate);
      }
      if (missingHere) {
        var rea = el("button", "au-link au-reanchor", "Re-anchor");
        rea.type = "button";
        rea.title = "Pick the element this comment should point to now";
        rea.onclick = function () {
          startReanchor(c);
        };
        actions.appendChild(rea);
      }
      var reply = el("button", "au-link", "Reply"),
        resolve = el("button", "au-link", c.resolved_at ? "Reopen" : "Resolve");
      reply.type = resolve.type = "button";
      reply.onclick = function () {
        toggleReply(c.id);
      };
      resolve.onclick = function () {
        withBusy(resolve, "…", function () {
          return setResolved(c, !c.resolved_at);
        });
      };
      actions.appendChild(reply);
      actions.appendChild(resolve);
      wrap.appendChild(actions);
    }
    return wrap;
  }
  function replyBox(c) {
    var box = el("div", "au-replybox");
    box.setAttribute("data-reply-box", c.id);
    var t = parse(c.target_json),
      area = el("textarea", "au-text au-smalltext"),
      actions = el("div", "au-reply-actions"),
      send = el("button", "au-send", "Send reply"),
      cancel = el("button", "au-link", "Cancel");
    area.placeholder = "Reply";
    area.wrap = "soft";
    // The server keeps 2,000 characters of a comment; stop typing there.
    area.maxLength = 2000;
    bindAutoSizeTextarea(area);
    send.type = cancel.type = "button";
    send.onclick = function () {
      var body = area.value.trim();
      if (!body) return;
      if (enqueueComment({ body: body, parent_id: c.id, target: t })) {
        area.value = "";
        autoSizeTextarea(area);
        box.classList.remove("is-open");
      }
    };
    cancel.onclick = function () {
      box.classList.remove("is-open");
    };
    actions.appendChild(send);
    actions.appendChild(cancel);
    box.appendChild(area);
    box.appendChild(actions);
    return box;
  }

  // ---- target resolution ladder (never a silent no-op) ----
  function isShown(e) {
    var r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    if (e.offsetParent === null && getComputedStyle(e).position !== "fixed")
      return false;
    return true;
  }
  // Open collapsed <details> ancestors so a hidden target can be revealed.
  function revealAncestors(e) {
    for (var p = e; p && p !== document.body; p = p.parentElement) {
      if (p.tagName === "DETAILS" && !p.open) p.open = true;
    }
  }
  function hideGhost() {
    ghost.style.display = "none";
    ghost._rect = null;
  }
  // Recompute the fixed-position ghost box from its stored document rect so it
  // tracks the page as the user scrolls (onViewport), instead of staying glued
  // to the viewport. No-op while hidden so scroll events during the reveal
  // delay or after close() do not resurrect it.
  function positionGhost() {
    var r = ghost._rect;
    if (!r || ghost.style.display === "none") return;
    ghost.style.left = Math.max(0, r.x - scrollX) + "px";
    ghost.style.top = Math.max(0, r.y - scrollY) + "px";
    ghost.style.width = r.w + "px";
    ghost.style.height = r.h + "px";
  }
  // Draw a dashed "ghost" box at the element's last-known document-coordinate
  // rect, for hidden/missing targets we cannot outline directly.
  function showGhost(rect, note) {
    if (!rect || !rect.w || !rect.h) {
      pageEvent("toast", { msg: note || "Target location is unknown." });
      return;
    }
    var targetY = Math.max(0, rect.y - innerHeight / 2 + rect.h / 2);
    scrollTo({ top: targetY, behavior: smoothScroll() });
    ghost._rect = rect;
    pageEvent("located", {
      left: rect.x - scrollX,
      right: rect.x - scrollX + rect.w,
    });
    setTimeout(function () {
      ghostLabel.textContent = note || "Approximate location";
      ghost.style.display = "block";
      positionGhost();
    }, 300);
  }
  // The ladder for one stored target, on the page it belongs to.
  function locate(t) {
    hideGhost();
    mark.style.display = "none";
    markT = null;
    var e = find(t);
    if (e) revealAncestors(e);
    if (e && isShown(e)) {
      // 2/3. Found and visible / off-screen -> scroll into view + pulse.
      markT = t;
      e.scrollIntoView({ block: "center", behavior: smoothScroll() });
      var er = e.getBoundingClientRect();
      pageEvent("located", { left: er.left, right: er.right });
      setTimeout(function () {
        update();
        pulse();
      }, 280);
    } else if (e) {
      // 4. Found but hidden (display:none / 0-size / collapsed) -> ghost at rect.
      showGhost(t.rect, "Target is hidden on this page");
    } else if (t.rect) {
      // 5. Not found (element changed/removed) -> ghost at last-known location.
      showGhost(
        t.rect,
        t.version_id ? "Target missing — page changed" : "Target not found",
      );
    } else {
      pageEvent("toast", {
        msg: "Couldn't locate this element on the current page.",
      });
    }
  }
  // What the panel needs to know about a stored target on this page.
  function healthOf(t) {
    var e = find(t);
    return !e ? "missing" : isShown(e) ? "ok" : "hidden";
  }
  // ---- page layer ends (pins, picker and pageCommand are further down) ----

  // "missing" | "hidden" | "ok" | "" (not known yet: the frame has not said).
  function anchorHealth(c, t) {
    if (MODE === "host") return health[String(c.id)] || "";
    return healthOf(t);
  }
  function commentById(id) {
    for (var i = 0; i < allComments.length; i++)
      if (String(allComments[i].id) === String(id)) return allComments[i];
    return null;
  }
  function focusComment(c) {
    var t = parse(c && c.target_json);
    var pagePath = (t && t.path) || (c && c.page_path);
    // 1. Another page WITHIN this artifact -> navigate there with a focus hint.
    //    A stray path (e.g. "/") is treated as the current page, never followed.
    if (
      pagePath &&
      withinArtifact(pagePath) &&
      !samePath(pagePath, currentPath())
    ) {
      if (MODE === "host") {
        pendingFocus = c.id;
        navigateFrame(navPath(pagePath));
      } else location.href = navPath(pagePath) + "#au=" + c.id;
      return;
    }
    if (!t) return; // untargeted comment on this page: nothing to locate
    // The frame is still loading: locate as soon as its page answers.
    if (MODE === "host" && !pageReady) {
      pendingFocus = c.id;
      return;
    }
    setActiveItem(c.id);
    active = t;
    toPage("focus", { target: t });
  }

  // ---- mutations ----
  // One request wrapper for /_au/comments. Injects artifact_key, and turns a
  // network failure into a Response-like { ok:false } so callers never leak an
  // unhandled rejection (postComment/setResolved run without their own catch).
  function api(method, payload) {
    payload.artifact_key = artifactKey;
    return fetch("/_au/comments", {
      method: method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(function () {
      return { ok: false, status: 0 };
    });
  }
  // ---- outbox: durable async posting ----
  // Comments enqueue locally (mirrored to localStorage) and a single-flight
  // drain loop posts them with a client_ref so retries after lost responses
  // never double-post. Posting never blocks composing the next comment, and
  // unsent comments survive reloads.
  var outboxKey = "au_outbox_" + artifactKey;
  var outbox = [];
  var draining = false;
  var drainTimer = null;
  var pauseUntil = 0;
  var authPromptOpen = false;
  function loadOutbox() {
    try {
      outbox = JSON.parse(localStorage.getItem(outboxKey) || "[]") || [];
    } catch (e) {
      outbox = [];
    }
    // A reload mid-send leaves "sending"; the client_ref makes re-posting safe.
    outbox.forEach(function (it) {
      if (it.state === "sending") it.state = "queued";
    });
  }
  function saveOutbox() {
    try {
      localStorage.setItem(outboxKey, JSON.stringify(outbox));
    } catch (e) {}
  }
  function newRef() {
    try {
      return crypto.randomUUID();
    } catch (e) {
      return "ref_" + Date.now() + "_" + Math.random().toString(36).slice(2);
    }
  }
  // Refs enqueued this render cycle; their pending nodes get a one-shot
  // entry animation so the posted comment visibly lands in the list.
  var newRefs = {};
  function enqueueComment(fields) {
    if (outbox.length >= 20) {
      showToast("Too many unsent comments — retry or discard some first.");
      return false;
    }
    var ref = newRef();
    newRefs[ref] = true;
    outbox.push({
      ref: ref,
      body: fields.body,
      parent_id: fields.parent_id || null,
      target: fields.target || null,
      page_path: currentPath(),
      version_id: versionId,
      state: "queued",
      tries: 0,
    });
    saveOutbox();
    renderList(allComments);
    // Pending roots render at the top; make the landing visible.
    if (!fields.parent_id) $("[data-list]").scrollTop = 0;
    drain();
    return true;
  }
  function scheduleDrain(ms) {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(drain, ms);
  }
  function nextQueued() {
    for (var i = 0; i < outbox.length; i++)
      if (outbox[i].state === "queued") return outbox[i];
    return null;
  }
  async function drain() {
    if (draining) return;
    if (Date.now() < pauseUntil) {
      scheduleDrain(pauseUntil - Date.now() + 100);
      return;
    }
    var item = nextQueued();
    if (!item) {
      // Queue drained: one reconciling refresh for ordering/badges.
      if (outbox.length === 0) scheduleLoad();
      return;
    }
    draining = true;
    item.state = "sending";
    saveOutbox();
    renderList(allComments);
    var r = await api("POST", {
      body: item.body,
      parent_id: item.parent_id || undefined,
      target: item.target || undefined,
      page_path: item.page_path,
      version_id: item.version_id,
      client_ref: item.ref,
    });
    draining = false;
    if (r.ok) {
      outbox = outbox.filter(function (x) {
        return x !== item;
      });
      saveOutbox();
      var j = null;
      try {
        j = await r.json();
      } catch (e) {}
      if (j && j.comment) allComments.push(j.comment);
      refreshBadge();
      renderList(allComments);
      renderPins();
      drain();
      return;
    }
    if (r.status === 401) {
      // No viewer session yet — collect an email once, then resume.
      outbox.forEach(function (it) {
        if (it.state === "sending" || it.state === "queued") it.state = "auth";
      });
      saveOutbox();
      renderList(allComments);
      resumeAuth();
      return;
    }
    if (r.status === 429) {
      var retry =
        Number(r.headers && r.headers.get && r.headers.get("Retry-After")) ||
        15;
      pauseUntil = Date.now() + retry * 1000;
      item.state = "queued";
      saveOutbox();
      renderList(allComments);
      scheduleDrain(retry * 1000 + 250);
      return;
    }
    if (r.status >= 400 && r.status < 500) {
      // Non-retryable client error (bad body, gone artifact, ...).
      item.state = "failed";
      saveOutbox();
      renderList(allComments);
      drain();
      return;
    }
    // Network failure / 5xx: back off, then give up into an explicit
    // retry/discard state — never silently drop.
    item.tries = (item.tries || 0) + 1;
    if (item.tries >= 3) {
      item.state = "failed";
      saveOutbox();
      renderList(allComments);
      drain();
      return;
    }
    item.state = "queued";
    saveOutbox();
    renderList(allComments);
    scheduleDrain(
      Math.min(2000 * Math.pow(2, item.tries), 30000) + Math.random() * 500,
    );
  }
  async function resumeAuth() {
    if (authPromptOpen) return;
    authPromptOpen = true;
    var ok = await collectEmail();
    authPromptOpen = false;
    if (!ok) return; // items stay parked with an "Add email" action
    outbox.forEach(function (it) {
      if (it.state === "auth") it.state = "queued";
    });
    saveOutbox();
    renderList(allComments);
    drain();
  }
  var loadTimer = null;
  function scheduleLoad() {
    clearTimeout(loadTimer);
    loadTimer = setTimeout(load, 400);
  }
  function pendingNode(item, isReply) {
    var wrap = el("div", "au-item is-pending");
    if (isReply) wrap.className = "au-reply is-pending";
    // One-shot entry animation on the render right after enqueue.
    if (newRefs[item.ref]) {
      delete newRefs[item.ref];
      wrap.classList.add("au-enter");
    }
    var inner = el("div", "au-comment");
    var meta = el("div", "au-meta");
    if (item.target && !isReply && describeTarget(item.target))
      meta.appendChild(
        el("span", "au-target-label", describeTarget(item.target)),
      );
    var chip;
    if (item.state === "failed")
      chip = el("span", "au-chip au-chip-failed", "Couldn't post");
    else if (item.state === "auth")
      chip = el(
        "span",
        "au-chip au-chip-auth",
        "Waiting for email — add it below",
      );
    else if (pauseUntil > Date.now())
      chip = el("span", "au-chip au-chip-sending", "Rate limited — retrying");
    else chip = el("span", "au-chip au-chip-sending", "Sending…");
    meta.appendChild(chip);
    inner.appendChild(meta);
    inner.appendChild(el("div", "au-textline", item.body));
    wrap.appendChild(inner);
    // The email itself is collected in the composer's single email step; the
    // parked item only points there (click) and offers Discard.
    if (item.state === "auth") {
      wrap.style.cursor = "pointer";
      wrap.onclick = resumeAuth;
    }
    if (item.state === "failed" || item.state === "auth") {
      var actions = el("div", "au-comment-actions");
      if (item.state === "failed") {
        var retry = el("button", "au-link", "Retry");
        retry.type = "button";
        retry.onclick = function () {
          item.state = "queued";
          item.tries = 0;
          saveOutbox();
          renderList(allComments);
          drain();
        };
        actions.appendChild(retry);
      }
      var discard = el("button", "au-link au-reanchor", "Discard");
      discard.type = "button";
      discard.onclick = function (e) {
        e.stopPropagation();
        outbox = outbox.filter(function (x) {
          return x !== item;
        });
        saveOutbox();
        renderList(allComments);
      };
      actions.appendChild(discard);
      // Inside .au-comment so the actions inherit its padding — appended to
      // the wrapper they sit flush against the next item.
      inner.appendChild(actions);
    }
    return wrap;
  }
  // Show the inline email field, mint a viewer session via the email gate, and
  // resolve true once authenticated. Used to authorize comments on public
  // artifacts without gating the whole artifact.
  // The email step takes over the composer as ONE sequential form: the draft
  // stays visible (dimmed, read-only) for context, and the only live controls
  // are the email input + "Add email & post" + Cancel. No competing buttons.
  function collectEmail() {
    return new Promise(function (resolve) {
      var composer = $("[data-composer]");
      var box = $("[data-emailgate]");
      var input = $("[data-email]");
      var submit = $("[data-email-submit]");
      var cancel = $("[data-email-cancel]");
      try {
        input.value = localStorage.getItem("au_email") || "";
      } catch (e) {}
      // System-initiated exit from select mode — not a picker opt-out.
      if (selecting && !reanchorFor) endSelect();
      closeReplyBoxes();
      openComposer(true);
      composer.classList.add("is-email");
      $("[data-body]").readOnly = true;
      box.classList.add("is-on");
      setTimeout(function () {
        input.focus();
      }, 0);
      function done(v) {
        composer.classList.remove("is-email");
        $("[data-body]").readOnly = false;
        box.classList.remove("is-on");
        submit.onclick = null;
        cancel.onclick = null;
        resolve(v);
      }
      submit.onclick = async function () {
        var email = input.value.trim();
        if (email.indexOf("@") < 1) {
          input.focus();
          return;
        }
        submit.disabled = true;
        try {
          var r = await fetch("/_au/gate/email", {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body:
              "artifact_key=" +
              encodeURIComponent(artifactKey) +
              "&email=" +
              encodeURIComponent(email),
          });
          submit.disabled = false;
          if (!r.ok) {
            showToast("Could not verify email.");
            return;
          }
          try {
            localStorage.setItem("au_email", email);
          } catch (e) {}
          loadMe();
          done(true);
        } catch (e) {
          submit.disabled = false;
          showToast("Could not verify email.");
        }
      };
      cancel.onclick = function () {
        done(false);
      };
    });
  }
  async function setResolved(c, resolved) {
    var r = await api("PATCH", { id: c.id, resolved: resolved });
    if (!r.ok) {
      showToast("Could not update comment.");
      return;
    }
    load();
  }
  function toggleReply(id) {
    panel.querySelectorAll(".au-replybox").forEach(function (box) {
      var open =
        box.getAttribute("data-reply-box") === String(id) &&
        !box.classList.contains("is-open");
      box.classList.toggle("is-open", open);
      if (open) {
        // One input context at a time: replying collapses the composer.
        // (endSelect, not cancelSelect: a context switch is not an opt-out.)
        if (selecting && !reanchorFor) endSelect();
        openComposer(false);
        var t = box.querySelector("textarea");
        setTimeout(function () {
          if (t) t.focus();
          if (box.scrollIntoView) box.scrollIntoView({ block: "nearest" });
        }, 0);
      }
    });
  }
  function parse(s) {
    try {
      return s ? JSON.parse(s) : null;
    } catch (e) {
      return null;
    }
  }
  // Remembered, so the highlight survives the list being redrawn (new
  // comments, anchor health arriving from the frame).
  var activeId = null;
  function setActiveItem(id) {
    activeId = id;
    panel.querySelectorAll(".au-item").forEach(function (it) {
      it.classList.toggle("is-active", it.dataset.auId === String(id));
    });
  }

  // ---- persistent pins (all on-page targeted comments at once) ----
  // The panel says which comments sit on this page; the page layer draws a
  // numbered pin for each one that asked for it.
  function renderPins() {
    var items = [];
    var n = 0;
    allComments.forEach(function (c) {
      if (c.parent_comment_id) return;
      var t = parse(c.target_json);
      if (!t) return;
      if (t.path && !samePath(t.path, currentPath())) return;
      var pinned = pinsOn && !(hideResolved && c.resolved_at);
      if (pinned) n++;
      items.push({
        id: c.id,
        t: t,
        n: pinned ? n : 0,
        title: c.body ? c.body.slice(0, 80) : "",
      });
    });
    toPage("sync", { items: items });
  }
  // (page layer)
  function clearPins() {
    pinEls.forEach(function (p) {
      p.remove();
    });
    pinEls = [];
  }
  function drawPins(items) {
    clearPins();
    var map = {};
    (items || []).forEach(function (it) {
      if (!it || !it.t) return;
      map[String(it.id)] = healthOf(it.t);
      if (!it.n) return;
      var pin = el("button", "au-pin", String(it.n));
      pin.dataset.auWidget = "1";
      pin.title = String(it.title || "");
      pin._t = it.t;
      pin.onclick = function () {
        pageEvent("pin", { id: it.id });
      };
      root.appendChild(pin);
      pinEls.push(pin);
    });
    positionPins();
    // Only a panel in another document needs to be told.
    if (MODE === "page") pageEvent("health", { map: map });
  }
  function positionPins() {
    pinEls.forEach(function (pin) {
      var t = pin._t,
        e = find(t),
        r;
      if (e && isShown(e)) r = e.getBoundingClientRect();
      else if (t.rect)
        r = {
          left: t.rect.x - scrollX,
          top: t.rect.y - scrollY,
          width: t.rect.w,
          height: t.rect.h,
        };
      else {
        pin.style.display = "none";
        return;
      }
      pin.style.display = "flex";
      pin.style.left = Math.max(2, r.left - 9) + "px";
      pin.style.top = Math.max(2, r.top - 9) + "px";
    });
  }

  // ---- toast ----
  var toastEl = null,
    toastTimer = null;
  function showToast(msg) {
    if (!toastEl) {
      toastEl = el("div", "au-toast", "");
      toastEl.dataset.auWidget = "1";
      popover(toastEl);
      root.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    showTop(toastEl);
    toastEl.classList.add("is-on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove("is-on");
      hideTop(toastEl);
    }, 3200);
  }

  // ---- hand to agent ----
  var agentShareUrl = "";
  function setAgentOpen(on) {
    $("[data-agent-panel]").classList.toggle("is-open", !!on);
    // The card shrinks to the hand-off alone.
    var box = sizeBox();
    if (box) box.classList.toggle("is-agent", !!on);
    fitAgentPrompt();
  }
  function fitAgentPrompt() {
    var area = $("[data-agent-prompt]");
    if (sizeBox() && !mobileSheet()) autoSizeTextarea(area);
    else if (area) area.style.height = "";
  }
  async function openAgent() {
    setAgentOpen(true);
    var area = $("[data-agent-prompt]");
    // The box is as tall as what it says, each time what it says changes.
    function say(text) {
      area.value = text;
      fitAgentPrompt();
    }
    say("Generating a secure agent prompt…");
    agentShareUrl = "";
    try {
      var r = await fetch("/_au/agent-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ artifact_key: artifactKey }),
      });
      if (!r.ok) {
        say(
          r.status === 403
            ? "Verify your email first, then try again."
            : "Could not create an agent token — open this artifact through the access prompt first.",
        );
        return;
      }
      var j = await r.json();
      say(j.prompt || "");
      agentShareUrl = j.share_url || "";
    } catch (e) {
      say("Could not create an agent token.");
    }
  }
  // The dock spells "Hand to your agent" out until it has been opened once
  // on this artifact, then keeps the icon. (The bar always has room.)
  var agentKey = "au_cta_dismissed_" + artifactKey;
  var agentSeen = false;
  try {
    agentSeen = localStorage.getItem(agentKey) === "1";
  } catch (e) {}
  function handToAgent() {
    if (!agentSeen) {
      agentSeen = true;
      try {
        localStorage.setItem(agentKey, "1");
      } catch (e) {}
      placeDock();
    }
    if (!panel.classList.contains("is-open")) open();
    openAgent();
  }
  function copyText(t) {
    if (!t) return;
    try {
      navigator.clipboard.writeText(t).then(
        function () {
          showToast("Copied to clipboard.");
        },
        function () {
          showToast("Copy failed — select the text and copy manually.");
        },
      );
    } catch (e) {
      showToast("Copy failed — select the text and copy manually.");
    }
  }

  // ---- select element mode ----
  // (page layer) The picker: hover outline, then one click names the element.
  function over(e) {
    if (!picking || insideWidget(e.target)) return;
    setBox(hover, e.target);
    setHoverTip(e.target);
  }
  function setHoverTip(elm) {
    var r = elm.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      hoverTip.style.display = "none";
      return;
    }
    var tag = elm.localName || "element";
    hoverTip.textContent = labelFor(elm) + "  ·  <" + tag + ">";
    hoverTip.style.display = "block";
    var top = r.top - 26;
    hoverTip.style.top =
      (top < 4 ? Math.min(innerHeight - 24, r.top + 4) : top) + "px";
    hoverTip.style.left = Math.min(Math.max(4, r.left), innerWidth - 60) + "px";
  }
  function pick(e) {
    if (!picking || insideWidget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    pageEvent("picked", { target: targetFrom(e.target) });
  }
  // Esc inside the frame: the panel's own listener cannot hear it.
  function pageKey(e) {
    if (e.key === "Escape" && picking) {
      e.preventDefault();
      e.stopImmediatePropagation();
      pageEvent("pickCancel");
    }
  }
  function setPicking(on) {
    on = !!on;
    if (on === picking) return;
    picking = on;
    document.documentElement.classList.toggle("au-selecting", on);
    var f = on ? "addEventListener" : "removeEventListener";
    document[f]("mouseover", over, true);
    document[f]("click", pick, true);
    if (MODE === "page") document[f]("keydown", pageKey, true);
    if (!on) {
      hover.style.display = "none";
      hoverTip.style.display = "none";
    }
  }
  function onViewport() {
    update();
    positionPins();
    positionGhost();
  }
  // What the panel may ask of the page. In dock mode these are plain calls;
  // under the bar they arrive as messages from the shell.
  function pageCommand(type, d) {
    d = d || {};
    if (type === "mark") {
      markT = d.target || null;
      update();
    } else if (type === "clear") {
      markT = null;
      mark.style.display = "none";
      hideGhost();
    } else if (type === "pick") setPicking(d.on);
    else if (type === "sync") drawPins(d.items);
    else if (type === "focus") {
      if (d.target) locate(d.target);
    } else if (type === "print") window.print();
  }
  // What the page tells the panel.
  function pageEvent(type, d) {
    if (MODE === "page") postUp(type, d);
    else uiEvent(type, d);
  }
  // ---- page layer ends ----

  // Panel -> page.
  function toPage(type, d) {
    if (MODE !== "host") pageCommand(type, d);
    else if (pageReady) postDown(type, d);
  }
  // Page -> panel.
  function uiEvent(type, d) {
    d = d || {};
    if (type === "picked") onPicked(d.target);
    else if (type === "pickCancel") {
      if (selecting) cancelSelect();
    } else if (type === "pin") {
      var c = commentById(d.id);
      if (c) focusComment(c);
    } else if (type === "toast") showToast(String(d.msg || "").slice(0, 200));
    else if (type === "health") setHealth(d.map);
    else if (type === "located") onLocated(d);
  }
  // ---- the floating panel under the bar ----
  // The panel floats over the right of the page instead of narrowing it, so
  // it can sit on the very thing the reader asked to see. Then it steps
  // aside: it slides off to a strip on the edge, and comes back when the
  // strip or the bar's Comments button is pressed.
  var colBack = null;
  var colSize = null;
  var colSide = "right";
  // What carries the panel's height: the card under the bar, or the dock's
  // own panel. Both are as tall as their contents up to the default in the
  // stylesheet, until the reader sets a height of their own.
  function sizeBox() {
    return colEl || (MODE === "dock" ? panel : null);
  }
  function sizable() {
    return !!sizeBox() && !mobileSheet();
  }
  // The dock's panel hangs above a dock in a bottom corner, so there its free
  // edge, and the handle, is the top one.
  function sizedFromTop() {
    return (
      sizeBox() === panel &&
      (panel.classList.contains("by-br") || panel.classList.contains("by-bl"))
    );
  }
  function setColHeight(h) {
    var box = sizeBox();
    if (!box) return;
    var px = Math.round(Number(h));
    if (!isFinite(px) || px <= 0) {
      box.classList.remove("is-sized");
      box.style.removeProperty("--au-col-h");
      return;
    }
    var room = colEl
      ? colEl.parentNode.getBoundingClientRect().height - 16
      : innerHeight - 88;
    px = Math.max(220, Math.min(room > 220 ? room : 220, px));
    box.style.setProperty("--au-col-h", px + "px");
    box.classList.add("is-sized");
  }
  function keepColHeight() {
    var box = sizeBox();
    try {
      if (box.classList.contains("is-sized"))
        localStorage.setItem(
          "au_col_h",
          String(parseInt(box.style.getPropertyValue("--au-col-h"), 10)),
        );
      else localStorage.removeItem("au_col_h");
    } catch (e) {}
  }
  function mountColSize() {
    var box = sizeBox();
    colSize = el("div", "au-col-size");
    colSize.tabIndex = 0;
    colSize.setAttribute("role", "separator");
    colSize.setAttribute("aria-orientation", "horizontal");
    colSize.setAttribute("aria-label", "Resize the comments panel");
    colSize.title = "Drag to resize. Double-click to reset.";
    colSize.addEventListener("pointerdown", function (e) {
      if (!sizable()) return;
      var was = box.getBoundingClientRect();
      var fromTop = sizedFromTop();
      var grab = fromTop ? e.clientY - was.top : was.bottom - e.clientY;
      function onMove(ev) {
        box.style.transition = "none";
        setColHeight(
          fromTop
            ? was.bottom - (ev.clientY - grab)
            : ev.clientY + grab - was.top,
        );
      }
      function onUp() {
        document.documentElement.classList.remove("au-dragging");
        colSize.removeEventListener("pointermove", onMove);
        colSize.removeEventListener("pointerup", onUp);
        colSize.removeEventListener("pointercancel", onUp);
        try {
          colSize.releasePointerCapture(e.pointerId);
        } catch (ex) {}
        box.style.transition = "";
        keepColHeight();
      }
      e.preventDefault();
      document.documentElement.classList.add("au-dragging");
      try {
        colSize.setPointerCapture(e.pointerId);
      } catch (ex) {}
      colSize.addEventListener("pointermove", onMove);
      colSize.addEventListener("pointerup", onUp);
      colSize.addEventListener("pointercancel", onUp);
    });
    colSize.addEventListener("dblclick", function () {
      setColHeight(0);
      keepColHeight();
    });
    colSize.addEventListener("keydown", function (e) {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      // The arrow moves the edge the handle is on.
      var grows = (e.key === "ArrowDown") !== sizedFromTop();
      setColHeight(box.getBoundingClientRect().height + (grows ? 40 : -40));
      keepColHeight();
    });
    box.appendChild(colSize);
    try {
      setColHeight(parseInt(localStorage.getItem("au_col_h") || "", 10));
    } catch (e) {}
  }
  var asideForPick = false;
  function floating() {
    return MODE === "host" && !!colEl && !mobileSheet();
  }
  // Right by default; the reader drags the header to put it on the left, off
  // whatever they want to click, and it stays there for this browser.
  function setColSide(side) {
    colSide = side === "left" ? "left" : "right";
    if (!colEl) return;
    colEl.classList.toggle("at-left", colSide === "left");
    colEl.style.transition = "";
    colEl.style.left = "";
    placeCol();
    try {
      localStorage.setItem("au_col_side", colSide);
    } catch (e) {}
  }
  function dragCol(e) {
    if (!floating() || colEl.classList.contains("is-aside")) return;
    var head = e.currentTarget;
    var stage = colEl.parentNode.getBoundingClientRect();
    var start = colEl.getBoundingClientRect();
    var dx = e.clientX - start.left;
    var moved = false;
    function onMove(ev) {
      if (!moved && Math.abs(ev.clientX - e.clientX) < 4) return;
      moved = true;
      var x = ev.clientX - stage.left - dx;
      x = Math.max(8, Math.min(stage.width - start.width - 8, x));
      colEl.style.transition = "none";
      colEl.style.left = x + "px";
      colEl.style.right = "auto";
    }
    function onUp() {
      document.documentElement.classList.remove("au-dragging");
      head.removeEventListener("pointermove", onMove);
      head.removeEventListener("pointerup", onUp);
      head.removeEventListener("pointercancel", onUp);
      try {
        head.releasePointerCapture(e.pointerId);
      } catch (ex) {}
      if (!moved) return;
      var r = colEl.getBoundingClientRect();
      setColSide(
        r.left + r.width / 2 < stage.left + stage.width / 2 ? "left" : "right",
      );
    }
    e.preventDefault();
    document.documentElement.classList.add("au-dragging");
    try {
      head.setPointerCapture(e.pointerId);
    } catch (ex) {}
    head.addEventListener("pointermove", onMove);
    head.addEventListener("pointerup", onUp);
    head.addEventListener("pointercancel", onUp);
  }
  function setAside(on) {
    if (!colEl) return;
    on = !!on && floating() && panel.classList.contains("is-open");
    colEl.classList.toggle("is-aside", on);
    if (on && !colBack) {
      colBack = el("button", "au-col-back");
      colBack.type = "button";
      colBack.title = "Show comments";
      colBack.setAttribute("aria-label", "Show comments");
      // A tab in the bar's own colours, so it reads as a control and not as
      // a blank edge: which way it opens, and what is behind it.
      var tab = el("span", "au-col-tab");
      tab.appendChild(icon("back"));
      tab.appendChild(icon("comment"));
      colBack.appendChild(tab);
      colBack.onclick = function () {
        setAside(false);
        try {
          panel.focus();
        } catch (e) {}
      };
      colEl.appendChild(colBack);
    }
    if (on) panel.setAttribute("inert", "");
    else panel.removeAttribute("inert");
  }
  // Keeps the page's own scrollbar clear of the panel, where the frame's
  // document can be measured (a PDF or an image cannot; it gets the margin).
  function placeCol() {
    if (!colEl) return;
    var bar = 0;
    if (floating()) {
      try {
        var w = frame.contentWindow;
        bar = Math.max(
          0,
          Math.min(
            24,
            w.innerWidth - w.document.documentElement.clientWidth || 0,
          ),
        );
      } catch (e) {
        bar = 0;
      }
    }
    colEl.style.right = floating() && colSide !== "left" ? 8 + bar + "px" : "";
  }
  // The page says where the located element sits, left to right, in its own
  // viewport. If the panel is over any of it, the panel steps aside.
  function onLocated(d) {
    if (!floating() || !panel.classList.contains("is-open")) return;
    if (colEl.classList.contains("is-aside")) return;
    var c = colEl.getBoundingClientRect();
    var f = frame.getBoundingClientRect();
    var left = Number(d.left);
    var right = Number(d.right);
    if (!isFinite(left) || !isFinite(right)) return;
    if (right > c.left - f.left + 4 && left < c.right - f.left - 4)
      setAside(true);
  }
  function setHealth(map) {
    var next = {};
    var changed = false;
    for (var k in map || {})
      if (/^(ok|hidden|missing)$/.test(map[k])) next[k] = map[k];
    for (var a in next) if (health[a] !== next[a]) changed = true;
    for (var b in health) if (!(b in next)) changed = true;
    health = next;
    // A reply being typed lives in the list; do not redraw it away.
    if (changed && !panel.querySelector(".au-replybox.is-open"))
      renderList(allComments);
  }
  function onPicked(picked) {
    if (!selecting || !picked || typeof picked !== "object") return;
    if (reanchorFor) {
      var c = reanchorFor;
      endSelect();
      reanchorComment(c, picked);
      return;
    }
    target = picked;
    active = target;
    // endSelect() hands focus back to the open composer, so the picked
    // element can be commented on without a second click.
    endSelect();
    renderTarget();
  }
  function startReanchor(c) {
    reanchorFor = c;
    startSelect();
  }
  async function reanchorComment(c, tgt) {
    var ok = false;
    try {
      var r = await api("PATCH", { id: c.id, target: tgt });
      ok = r.ok;
    } catch (e) {}
    showToast(ok ? "Re-anchored to the new element." : "Could not re-anchor.");
    if (ok) load();
  }
  function onKey(e) {
    if (e.key === "Escape" && selecting) {
      // Consume the keypress entirely: without this the same Esc reaches the
      // panel handler (selecting is false by then) and closes the whole panel.
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelSelect();
    }
  }
  // Explicitly leaving select mode (Esc, Cancel, toggle) opts out of the
  // picker auto-arming for the rest of this page view; explicitly starting it
  // opts back in. A successful pick is not an opt-out (endSelect directly).
  var pickerOptOut = false;
  function cancelSelect() {
    pickerOptOut = true;
    endSelect();
  }
  function armSelect() {
    if (pickerOptOut) {
      openComposer(true);
      return;
    }
    startSelect();
  }
  function toggleSelect() {
    if (selecting) cancelSelect();
    else {
      pickerOptOut = false;
      startSelect();
    }
  }
  function renderSelectState() {
    var composing = selecting && !reanchorFor;
    var btnSel = $("[data-select]");
    btnSel.textContent = composing ? "✕ Stop selecting" : "⌖ Select element";
    btnSel.setAttribute("aria-pressed", composing ? "true" : "false");
    $("[data-selectbar]").classList.toggle("is-on", composing);
    renderTarget();
  }
  function startSelect() {
    if (selecting) return;
    selecting = true;
    if (!reanchorFor) {
      openComposer(true);
      renderSelectState();
    } else {
      banner.classList.add("is-on");
      showTop(banner);
    }
    document.addEventListener("keydown", onKey, true);
    toPage("pick", { on: true });
    // Re-anchoring needs the whole page and nothing from the panel. Writing a
    // comment needs the panel, so there it stays where the reader put it.
    if (reanchorFor) {
      asideForPick = true;
      setAside(true);
    }
  }
  function endSelect() {
    var wasComposing = selecting && !reanchorFor;
    selecting = false;
    reanchorFor = null;
    banner.classList.remove("is-on");
    hideTop(banner);
    document.removeEventListener("keydown", onKey, true);
    toPage("pick", { on: false });
    if (asideForPick) {
      asideForPick = false;
      setAside(false);
    }
    if (wasComposing) {
      renderSelectState();
      // Esc/cancel strands focus on the page; return it to the open composer.
      if ($("[data-composer]").classList.contains("is-open")) focusBody();
    }
  }

  // ---- publisher context (role probe; adds an Admin deep link for owners) --
  // The same probe carries agent presence, re-read on every open and every
  // minute while open so "2 min ago" stays honest.
  var contextLoaded = false;
  var viewerRole = "viewer";
  var presenceTimer = null;
  function agoLabel(ts) {
    var s = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts || 0));
    if (s < 45) return "just now";
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return Math.round(s / 86400) + " d ago";
  }
  function renderPresence(agent) {
    var box = $("[data-presence]");
    if (!box) return;
    if (!agent) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.classList.toggle("is-watching", !!agent.watching);
    var who = agent.label ? "An agent (" + agent.label + ")" : "An agent";
    if (agent.watching)
      box.textContent =
        who + " checked this page " + agoLabel(agent.last_seen_at) + ".";
    else if (agent.last_seen_at)
      box.textContent =
        "No agent is watching right now · last checked " +
        agoLabel(agent.last_seen_at) +
        ".";
    else box.textContent = "No agent is watching right now.";
  }
  function loadPresence() {
    fetch(
      "/_au/artifact-context?artifact_key=" + encodeURIComponent(artifactKey),
    )
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        renderPresence(j && j.agent ? j.agent : null);
      })
      .catch(function () {});
  }
  // Private feedback: one passive line, no controls. Viewers learn who sees
  // their comments; publishers that each viewer sees only their own threads.
  function renderPrivacy(j) {
    var box = $("[data-privacy]");
    if (!box) return;
    if (!j || j.feedback !== "private") {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.textContent =
      j.role === "publisher"
        ? "Private feedback: each viewer sees only their own threads."
        : "Private feedback: only you and the publisher see your comments.";
  }
  function loadContext() {
    if (contextLoaded) return;
    contextLoaded = true;
    fetch(
      "/_au/artifact-context?artifact_key=" + encodeURIComponent(artifactKey),
    )
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        renderPresence(j && j.agent ? j.agent : null);
        renderPrivacy(j);
        if (j && j.role) viewerRole = j.role;
        if (!j || j.role !== "publisher" || !j.admin_url) return;
        loadVersions();
        adminUrl = String(j.admin_url);
        if (j.share_url && !shareUrl) {
          shareUrl = String(j.share_url);
          mountShare();
        }
      })
      .catch(function () {});
  }

  // ---- share (publishers only) ----
  // Each control is a plain link to the share sheet, so it still works as a
  // new tab (phones, middle-click, a blocked popup). On a desktop it opens as
  // a small window over the artifact instead, with no handle back to this
  // page: the sheet runs with the publisher's admin session and this realm
  // is the artifact's.
  var shareBtn = null;
  function openShare(e) {
    if (mobileSheet() || !window.open) return;
    var w = 480;
    var h = Math.max(520, Math.min(760, (screen.availHeight || 800) - 80));
    var x = Math.round(
      (window.screenX || 0) + Math.max(0, ((window.outerWidth || w) - w) / 2),
    );
    var y = Math.round(
      (window.screenY || 0) + Math.max(0, ((window.outerHeight || h) - h) / 2),
    );
    try {
      window.open(
        this.href,
        "_blank",
        "popup,noopener,noreferrer,width=" +
          w +
          ",height=" +
          h +
          ",left=" +
          x +
          ",top=" +
          y,
      );
      e.preventDefault();
    } catch (err) {}
  }
  function shareControl(cls, label) {
    var a = control("a", cls, "share", label || "Share");
    a.href = shareUrl;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = "Share this artifact";
    a.setAttribute("aria-label", "Share this artifact");
    a.onclick = openShare;
    return a;
  }
  function mountShare() {
    if (!shareUrl || shareBtn) return;
    shareBtn = shareControl("au-cbtn-share");
    controls.insertBefore(shareBtn, agentBtn);
    if (MODE === "host") mountAccessChip();
    placeDock();
  }

  // ---- versions (publishers only) ----
  // The server answers /_au/versions for the publishing workspace alone, so
  // this section simply never renders for viewers.
  function loadVersions() {
    fetch("/_au/versions?artifact_key=" + encodeURIComponent(artifactKey))
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        renderVersions(j && j.versions ? j.versions : null);
      })
      .catch(function () {});
  }
  // "2 files modified", "3 files: 1 added, 2 modified".
  function changesLabel(c) {
    if (!c) return "first version";
    var parts = [];
    if (c.added) parts.push([c.added, "added"]);
    if (c.changed) parts.push([c.changed, "modified"]);
    if (c.removed) parts.push([c.removed, "removed"]);
    if (!parts.length) return "no file changes";
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i][0];
    var files = total + (total === 1 ? " file" : " files");
    if (parts.length === 1) return files + " " + parts[0][1];
    return (
      files +
      ": " +
      parts
        .map(function (p) {
          return p[0] + " " + p[1];
        })
        .join(", ")
    );
  }
  function commentsLabel(c) {
    var total = c ? Number(c.total || 0) : 0;
    if (!total) return "no comments";
    var open = Number(c.open || 0);
    return (
      total +
      " comment" +
      (total === 1 ? "" : "s") +
      (open ? " · " + open + " open" : "")
    );
  }
  function renderVersions(list) {
    var box = $("[data-versions]");
    if (!box) return;
    if (!list || !list.length) {
      box.hidden = true;
      return;
    }
    var total = list.length; // newest first; v1 is the oldest shown
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === versionId) idx = i;
    var viewing = idx >= 0 ? list[idx] : list[0];
    var num = idx >= 0 ? total - idx : total;
    versionLabel =
      "v" + num + " of " + total + (viewing.current ? "" : ", not current");
    renderMeta();
    box.hidden = false;
    box.innerHTML = "";
    var toggle = el("button", "au-versions-toggle", "");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    toggle.appendChild(el("span", "au-versions-caret", "▸"));
    toggle.appendChild(
      el(
        "span",
        "au-versions-summary",
        "Versions · v" +
          num +
          " of " +
          total +
          (viewing.current ? " · current" : " · not current") +
          " · " +
          agoLabel(viewing.completed_at || viewing.created_at),
      ),
    );
    var ul = el("ul", "au-versions-list", "");
    ul.hidden = true;
    list.forEach(function (v, i) {
      var li = el(
        "li",
        "au-version" + (v.id === versionId ? " is-viewing" : ""),
        "",
      );
      var a = el("a", "au-version-link", "v" + (total - i));
      a.href = v.url;
      a.title =
        v.id === versionId
          ? "The version you are viewing"
          : "Open this version";
      li.appendChild(a);
      li.appendChild(
        el(
          "span",
          "au-version-meta",
          agoLabel(v.completed_at || v.created_at) +
            (v.current ? " · current" : "") +
            (v.id === versionId && !v.current ? " · viewing" : ""),
        ),
      );
      if (v.change_note)
        li.appendChild(el("span", "au-version-note", v.change_note));
      li.appendChild(
        el(
          "span",
          "au-version-detail",
          changesLabel(v.changes) + " · " + commentsLabel(v.comments),
        ),
      );
      ul.appendChild(li);
    });
    toggle.onclick = function () {
      var show = ul.hidden;
      ul.hidden = !show;
      toggle.classList.toggle("is-open", show);
      toggle.setAttribute("aria-expanded", show ? "true" : "false");
    };
    box.appendChild(toggle);
    box.appendChild(ul);
  }

  // ---- open / close (close == minimize; launcher is never removed) ----
  function open() {
    panel.classList.add("is-open");
    btn.setAttribute("aria-expanded", "true");
    closeMenu();
    if (MODE === "host") {
      colEl.classList.add("is-open");
      placeCol();
    } else {
      showTop(panel);
      restorePanelPos();
      placeDock();
    }
    if (!allComments.length) showSkeleton();
    if (contextLoaded) loadPresence();
    loadContext();
    clearInterval(presenceTimer);
    presenceTimer = setInterval(loadPresence, 60000);
    load().then(startWatch);
    markSync();
    setTimeout(function () {
      try {
        panel.focus();
      } catch (e) {}
    }, 0);
  }
  function close() {
    panel.classList.remove("is-open");
    btn.setAttribute("aria-expanded", "false");
    if (MODE === "host") {
      setAside(false);
      colEl.classList.remove("is-open");
    } else {
      hideTop(panel);
      placeDock();
    }
    stopWatch();
    clearInterval(presenceTimer);
    presenceTimer = null;
    endSelect();
    toPage("clear");
    setAgentOpen(false);
    try {
      (tab.classList.contains("is-on") ? tab : btn).focus();
    } catch (e) {}
  }
  // Escape: backs out of the email step first, never discards a draft, and
  // only closes the panel when nothing is in flight. Tab is trapped within.
  panel.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !selecting) {
      e.stopPropagation();
      var composer = $("[data-composer]");
      if (composer.classList.contains("is-email")) {
        $("[data-email-cancel]").click();
        return;
      }
      if (hasDraft()) return;
      close();
    } else if (e.key === "Tab") {
      // Beside the page the panel is part of the shell, not a dialog.
      if (MODE !== "host" || mobileSheet()) trapTab(e);
    }
  });
  // ---- draggable panel (desktop) ----
  // The panel can cover the very element being discussed; grab the header to
  // move it. Position persists for the session. The mobile sheet stays put.
  function mobileSheet() {
    return matchMedia("(max-width:640px)").matches;
  }
  function clampPanelPos(x, y) {
    // Keep the WHOLE panel on-screen — a half-dragged-off panel hides the
    // composer with no obvious way back.
    var r = panel.getBoundingClientRect();
    return {
      x: Math.min(Math.max(8, x), Math.max(8, innerWidth - r.width - 8)),
      y: Math.min(Math.max(8, y), Math.max(8, innerHeight - r.height - 8)),
    };
  }
  function applyPanelPos(pos) {
    panel.style.left = pos.x + "px";
    panel.style.top = pos.y + "px";
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    anchorPanel();
  }
  function clearPanelPos() {
    panel.style.left = "";
    panel.style.top = "";
    panel.style.right = "";
    panel.style.bottom = "";
    anchorPanel();
  }
  // The dock's panel opens beside the dock, in its corner, until the reader
  // drags it somewhere of their own.
  function anchorPanel() {
    if (MODE !== "dock") return;
    ["br", "bl", "tr", "tl"].forEach(function (at) {
      panel.classList.toggle("by-" + at, !panel.style.left && at === dockAt);
    });
  }
  function restorePanelPos() {
    if (mobileSheet()) {
      clearPanelPos();
      return;
    }
    var pos = null;
    try {
      pos = JSON.parse(sessionStorage.getItem("au_panel_pos") || "null");
    } catch (e) {}
    if (pos) applyPanelPos(clampPanelPos(pos.x, pos.y));
  }
  $("[data-head]").addEventListener("pointerdown", function (e) {
    if (mobileSheet()) return;
    if (e.target.closest && e.target.closest("button,a")) return;
    if (MODE === "host") {
      dragCol(e);
      return;
    }
    var r = panel.getBoundingClientRect();
    var dx = e.clientX - r.left,
      dy = e.clientY - r.top,
      moved = false;
    function onMove(ev) {
      moved = true;
      applyPanelPos(clampPanelPos(ev.clientX - dx, ev.clientY - dy));
    }
    function onUp() {
      document.documentElement.classList.remove("au-dragging");
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      if (!moved) return;
      var fin = panel.getBoundingClientRect();
      try {
        sessionStorage.setItem(
          "au_panel_pos",
          JSON.stringify({ x: fin.left, y: fin.top }),
        );
      } catch (ex) {}
    }
    e.preventDefault();
    document.documentElement.classList.add("au-dragging");
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
  });

  function trapTab(e) {
    var nodes = panel.querySelectorAll(
      'button,[href],input,textarea,[tabindex]:not([tabindex="-1"])',
    );
    var list = [];
    for (var i = 0; i < nodes.length; i++)
      if (nodes[i].offsetParent !== null) list.push(nodes[i]);
    if (!list.length) return;
    var first = list[0],
      last = list[list.length - 1],
      act = root.activeElement || document.activeElement;
    if (e.shiftKey && act === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && act === last) {
      e.preventDefault();
      first.focus();
    }
  }

  // ---- wire up ----
  btn.onclick = function () {
    // Stepped aside: the button brings the panel back, it does not close it.
    if (colEl && colEl.classList.contains("is-aside")) setAside(false);
    else if (panel.classList.contains("is-open")) close();
    else open();
  };
  $("[data-min]").onclick = close;
  agentBtn.onclick = handToAgent;
  moreBtn.onclick = function () {
    if (menu.classList.contains("is-on")) closeMenu();
    else openMenu();
  };
  $("[data-agent-close]").onclick = function () {
    setAgentOpen(false);
  };
  $("[data-agent-copy]").onclick = function () {
    copyText($("[data-agent-prompt]").value);
  };
  $("[data-agent-copylink]").onclick = function () {
    copyText(agentShareUrl);
  };
  var bodyTextarea = $("[data-body]");
  var sendButton = $("[data-send]");
  bodyTextarea.wrap = "soft";
  bindAutoSizeTextarea(bodyTextarea);
  bodyTextarea.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      sendButton.click();
    }
  });
  // Starting a comment arms the element picker by default, unless the viewer
  // opted out this session; posting with no target is a page-level comment.
  $("[data-new]").onclick = armSelect;
  $("[data-cancel-new]").onclick = function () {
    if (selecting) endSelect();
    openComposer(false);
    clearTarget();
  };
  $("[data-select]").onclick = toggleSelect;
  $("[data-target]").onclick = function () {
    if (!target && !selecting) toggleSelect();
  };
  $("[data-target]").onkeydown = function (e) {
    if (!target && !selecting && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      toggleSelect();
    }
  };
  banner.querySelector("[data-cancel-select]").onclick = cancelSelect;
  $("[data-hide-resolved]").onchange = function (e) {
    hideResolved = !!e.target.checked;
    renderList(allComments);
    renderPins();
  };
  $("[data-pins]").onchange = function (e) {
    pinsOn = !!e.target.checked;
    renderPins();
  };
  panel.querySelectorAll("[data-scope]").forEach(function (b) {
    b.onclick = function () {
      scope = b.getAttribute("data-scope");
      panel.querySelectorAll("[data-scope]").forEach(function (x) {
        x.classList.toggle("is-on", x === b);
      });
      renderList(allComments);
      renderPins();
    };
  });
  sendButton.onclick = function () {
    if (sendButton.disabled) return;
    var t = $("[data-body]"),
      body = t.value.trim();
    if (!body) return;
    // Posting is async via the outbox; the fresh form re-arms the picker
    // after a short, guarded visual transition.
    if (enqueueComment({ body: body, target: target })) {
      beginPostTransition(t, sendButton);
    }
  };

  // A viewport crossing the mobile breakpoint must drop any dragged inline
  // position so the bottom-sheet CSS can lay the panel out; desktop resizes
  // re-clamp a dragged panel back into view.
  addEventListener("resize", function () {
    panel
      .querySelectorAll("textarea.au-text:not([readonly])")
      .forEach(autoSizeTextarea);
    closeMenu();
    if (MODE === "host") {
      if (!floating()) setAside(false);
      placeCol();
    }
    if (mobileSheet()) {
      clearPanelPos();
      return;
    }
    if (panel.style.left) {
      var r = panel.getBoundingClientRect();
      applyPanelPos(clampPanelPos(r.left, r.top));
    }
  });

  // deep link: #au=<id> opens the panel and focuses that comment after load.
  async function handleDeepLink() {
    var m = /(?:^|[#&])au=(\d+)/.exec(location.hash);
    if (!m) return;
    open();
    // wait for comments
    for (var i = 0; i < 40 && !allComments.length; i++)
      await new Promise(function (r) {
        setTimeout(r, 50);
      });
    var c = allComments.filter(function (x) {
      return String(x.id) === m[1];
    })[0];
    if (c) focusComment(c);
  }

  // The hand-off card's rules, for the box that carries the panel's height.
  function agentCardCss(box) {
    var on = box + ".is-agent";
    var hidden = [
      "toolbar",
      "presence",
      "privacy",
      "versions",
      "loadbar",
      "list",
      "new",
      "composer",
      "abusebox",
      "col-size",
    ]
      .map(function (name) {
        return on + " .au-" + name;
      })
      .join(",");
    return (
      on +
      "{height:auto}" +
      hidden +
      "{display:none!important}" +
      on +
      " .au-agent{position:static;order:1;flex:0 1 auto;min-height:0}" +
      on +
      " .au-foot{order:2}" +
      box +
      " .au-agent-prompt{flex:0 0 auto;min-height:0;max-height:min(320px,40dvh)}"
    );
  }

  // ---- top layer ----
  // The Popover API puts the dock, panel and banner above the artifact's own
  // z-index, dialogs, popovers and fullscreen content.
  function popover(node) {
    try {
      node.setAttribute("popover", "manual");
    } catch (e) {}
  }
  function showTop(node) {
    try {
      if (
        node.showPopover &&
        node.isConnected &&
        !node.matches(":popover-open")
      )
        node.showPopover();
    } catch (e) {}
  }
  function hideTop(node) {
    try {
      if (node.hidePopover && node.matches(":popover-open")) node.hidePopover();
    } catch (e) {}
  }
  // Re-assert a popover to the TOP of the top-layer stack (last promoted wins).
  function reTop(node) {
    try {
      if (node.matches && node.matches(":popover-open")) {
        node.hidePopover();
        node.showPopover();
      } else showTop(node);
    } catch (e) {}
  }
  // After something else enters the top layer (a dialog/fullscreen), or the
  // host was moved, float our visible surfaces back above it.
  function promoteAll() {
    if (MODE !== "dock") return;
    if (dock.style.display !== "none") reTop(dock);
    if (tab.classList.contains("is-on")) reTop(tab);
    if (panel.classList.contains("is-open")) reTop(panel);
    if (banner.classList.contains("is-on")) reTop(banner);
    if (menu.classList.contains("is-on")) reTop(menu);
    if (toastEl && toastEl.classList.contains("is-on")) reTop(toastEl);
  }
  // Keep the host last in document order, even if the artifact appends its
  // own nodes, and ride into the fullscreen element so we stay visible there.
  function keepHostLast(again) {
    var mo = new MutationObserver(function () {
      if (
        !document.fullscreenElement &&
        document.documentElement.lastElementChild !== host
      ) {
        document.documentElement.appendChild(host);
        if (again) again();
      }
    });
    mo.observe(document.documentElement, { childList: true });
    document.addEventListener("fullscreenchange", function () {
      (document.fullscreenElement || document.documentElement).appendChild(
        host,
      );
      if (again) again();
    });
  }

  // ---- the menu behind "More" ----
  // The reader's own bar switch. "Hide the bar" asks the server to stop
  // framing this artifact for this browser (the cookie the shell also sets
  // for a page that refuses frames, with the reader's value and a long life).
  // The page then stands alone with the dock, whose menu has "Show the bar".
  function setBarHidden(hide) {
    if (!basePath) return;
    document.cookie =
      "au_bare=" +
      (hide ? "reader" : "") +
      "; Path=" +
      basePath +
      "; Max-Age=" +
      (hide ? 31536000 : 0) +
      "; Secure; SameSite=Lax";
    location.reload();
  }
  function menuItem(label, fn, cls) {
    var b = el("button", "au-menu-item" + (cls ? " " + cls : ""), label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.onclick = function () {
      closeMenu();
      fn();
    };
    return b;
  }
  function menuLink(label, href, cls) {
    var a = el("a", "au-menu-item" + (cls ? " " + cls : ""), label);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.setAttribute("role", "menuitem");
    return a;
  }
  function buildMenu() {
    menu.innerHTML = "";
    if (MODE === "host") {
      // On a phone the bar keeps Comments and this menu; the rest is here.
      if (shareUrl) {
        var share = menuLink("Share", shareUrl, "is-narrow");
        share.onclick = function (e) {
          closeMenu();
          openShare.call(share, e);
        };
        menu.appendChild(share);
      }
      menu.appendChild(
        menuItem("Hand to your agent", handToAgent, "is-narrow"),
      );
      menu.appendChild(
        menuItem("Copy link", function () {
          copyText(location.href);
        }),
      );
      menu.appendChild(menuItem("Print", printPage));
      menu.appendChild(
        menuItem("Hide the bar", function () {
          setBarHidden(true);
        }),
      );
    } else {
      menu.appendChild(
        menuItem("Move to the next corner", function () {
          var order = ["br", "bl", "tl", "tr"];
          dockAt = order[(order.indexOf(dockAt) + 1) % order.length];
          saveDock();
          placeDock();
        }),
      );
      menu.appendChild(
        menuItem(
          dockTucked ? "Keep on screen" : "Tuck to the edge",
          function () {
            dockTucked = !dockTucked;
            saveDock();
            placeDock();
          },
        ),
      );
    }
    if (MODE !== "host" && barHidden)
      menu.appendChild(
        menuItem("Show the bar", function () {
          setBarHidden(false);
        }),
      );
    if (siteUrl && !shareUrl) {
      var own = menuLink("Publish your own artifact", siteUrl);
      own.onclick = closeMenu;
      menu.appendChild(own);
    }
    if (adminUrl) {
      var admin = menuLink("Open in admin", adminUrl);
      admin.onclick = closeMenu;
      menu.appendChild(admin);
    }
  }
  function menuItems() {
    var out = [];
    menu.querySelectorAll(".au-menu-item").forEach(function (n) {
      if (n.offsetParent !== null || n.getClientRects().length) out.push(n);
    });
    return out;
  }
  function openMenu() {
    buildMenu();
    menu.classList.add("is-on");
    showTop(menu);
    moreBtn.setAttribute("aria-expanded", "true");
    // Under the control, or above it when there is no room below.
    var r = moreBtn.getBoundingClientRect(),
      w = menu.offsetWidth,
      h = menu.offsetHeight,
      top = r.bottom + 6;
    if (top + h > innerHeight - 8) top = Math.max(8, r.top - h - 6);
    menu.style.left =
      Math.min(Math.max(8, r.right - w), Math.max(8, innerWidth - w - 8)) +
      "px";
    menu.style.top = top + "px";
    var items = menuItems();
    if (items[0]) items[0].focus();
    document.addEventListener("pointerdown", menuAway, true);
    document.addEventListener("keydown", menuKey, true);
    // A click inside the frame never reaches this document; losing focus does.
    addEventListener("blur", closeMenu);
  }
  function closeMenu() {
    if (!menu.classList.contains("is-on")) return;
    menu.classList.remove("is-on");
    hideTop(menu);
    moreBtn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", menuAway, true);
    document.removeEventListener("keydown", menuKey, true);
    removeEventListener("blur", closeMenu);
  }
  function menuAway(e) {
    var path = e.composedPath ? e.composedPath() : [e.target];
    if (path.indexOf(menu) >= 0 || path.indexOf(moreBtn) >= 0) return;
    closeMenu();
  }
  function menuKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMenu();
      moreBtn.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    var items = menuItems();
    if (!items.length) return;
    var at = items.indexOf(root.activeElement || document.activeElement);
    e.preventDefault();
    items[
      (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
    ].focus();
  }

  // ---- the dock (dock mode) ----
  // One object instead of three. It starts bottom-right, moves out of the
  // way of the page's own fixed controls when nobody has placed it, can be
  // dragged to any corner, and can be tucked to a small tab on the edge.
  var dock = el("div", "au-dock");
  var grip = el("span", "au-grip");
  grip.innerHTML = ICON.grip;
  grip.title = "Drag to move";
  var tab = el("button", "au-tab");
  tab.type = "button";
  tab.title = "Show comments";
  tab.setAttribute("aria-label", "Show comments");
  tab.appendChild(icon("comment"));
  var tabBadge = el("span", "au-badge", "");
  tabBadge.style.display = "none";
  tab.appendChild(tabBadge);
  tab.onclick = open;
  dock.dataset.auWidget = tab.dataset.auWidget = "1";
  var dockKey = "au_dock_" + artifactKey;
  var dockAt = "br"; // b|t + r|l
  var dockTucked = false;
  var dockChosen = false; // placed by the viewer: never moved for them again
  try {
    var savedDock = JSON.parse(localStorage.getItem(dockKey) || "null");
    if (savedDock && /^[bt][rl]$/.test(savedDock.at)) {
      dockAt = savedDock.at;
      dockTucked = !!savedDock.tucked;
      dockChosen = true;
    }
  } catch (e) {}
  function saveDock() {
    dockChosen = true;
    try {
      localStorage.setItem(
        dockKey,
        JSON.stringify({ at: dockAt, tucked: dockTucked }),
      );
    } catch (e) {}
  }
  // Tucked means out of the way until it is used: the dock comes back while
  // the panel is open and returns to the edge when it closes.
  function placeDock() {
    if (MODE !== "dock") return;
    var openNow = panel.classList.contains("is-open");
    // On a phone the open sheet is the whole surface: nothing floats on it.
    var show = openNow ? !mobileSheet() : !dockTucked;
    dock.className = "au-dock at-" + dockAt + (agentSeen ? " is-compact" : "");
    dock.style.left = dock.style.top = "";
    dock.style.right = dock.style.bottom = "";
    dock.style.display = show ? "" : "none";
    var showTab = !show && !openNow;
    tab.className = "au-tab at-" + dockAt + (showTab ? " is-on" : "");
    if (show) showTop(dock);
    else hideTop(dock);
    if (showTab) showTop(tab);
    else hideTop(tab);
    anchorPanel();
    closeMenu();
  }
  dock.addEventListener("pointerdown", function (e) {
    if (e.button || (e.target.closest && e.target.closest("button,a"))) return;
    var r = dock.getBoundingClientRect();
    var dx = e.clientX - r.left,
      dy = e.clientY - r.top,
      sx = e.clientX,
      sy = e.clientY,
      moved = false;
    function onMove(ev) {
      if (!moved && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 5)
        return;
      if (!moved) {
        moved = true;
        closeMenu();
        dock.classList.add("is-dragging");
        document.documentElement.classList.add("au-dragging");
      }
      dock.style.left =
        Math.min(Math.max(4, ev.clientX - dx), innerWidth - r.width - 4) + "px";
      dock.style.top =
        Math.min(Math.max(4, ev.clientY - dy), innerHeight - r.height - 4) +
        "px";
      dock.style.right = dock.style.bottom = "auto";
    }
    function onUp() {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      document.documentElement.classList.remove("au-dragging");
      if (!moved) return;
      // Snap to the corner of the quadrant it was dropped in.
      var c = dock.getBoundingClientRect();
      dockAt =
        (c.top + c.height / 2 > innerHeight / 2 ? "b" : "t") +
        (c.left + c.width / 2 > innerWidth / 2 ? "r" : "l");
      saveDock();
      placeDock();
    }
    e.preventDefault();
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
  });
  // Is something of the page's own where the dock would sit? Fixed and
  // sticky boxes (a chat button, a bottom action bar, a sticky header), but
  // not a full-page wrapper that merely happens to be fixed. On a page that
  // does not scroll (an app filling the window) nothing ever moves out from
  // under the dock, so its buttons, links and fields count too.
  var INTERACTIVE =
    "a[href],button,input,select,textarea,summary,[role=button],[onclick]";
  function pageScrolls() {
    var de = document.documentElement,
      b = document.body;
    return (
      de.scrollHeight > innerHeight + 4 ||
      (!!b && b.scrollHeight > innerHeight + 4)
    );
  }
  // Points across a span, close enough together (24px) that a small round
  // button cannot sit between two of them.
  function probes(start, len) {
    var out = [],
      n = Math.max(1, Math.ceil(len / 24));
    for (var i = 0; i <= n; i++) out.push(start + 2 + ((len - 4) * i) / n);
    return out;
  }
  // Would the dock, parked in this corner, sit on something of the page's?
  // Its footprint is worked out the way the browser lays it out: against the
  // viewport without its scrollbars, at the margin the dock really has.
  function cornerBusy(at) {
    if (!document.elementsFromPoint) return false;
    var de = document.documentElement;
    var vw = de.clientWidth || innerWidth,
      vh = de.clientHeight || innerHeight;
    var box = dock.getBoundingClientRect();
    var w = box.width || 260,
      h = box.height || 40,
      m = box.width ? Math.max(0, Math.min(box.left, vw - box.right)) : 18;
    var xs = probes(at.charAt(1) === "r" ? vw - m - w : m, w);
    var ys = probes(at.charAt(0) === "b" ? vh - m - h : m, h);
    var limit = innerWidth * innerHeight * 0.4;
    var still = !pageScrolls();
    for (var i = 0; i < xs.length; i++)
      for (var k = 0; k < ys.length; k++) {
        var els = document.elementsFromPoint(xs[i], ys[k]);
        for (var j = 0; j < els.length && j < 12; j++) {
          var n = els[j];
          if (
            insideWidget(n) ||
            n === document.documentElement ||
            n === document.body
          )
            continue;
          var pos = getComputedStyle(n).position;
          if (pos === "fixed" || pos === "sticky") {
            var r = n.getBoundingClientRect();
            if (r.width * r.height < limit) return true;
          } else if (still && n.matches && n.matches(INTERACTIVE)) return true;
        }
      }
    return false;
  }
  // Until the viewer places the dock themselves, keep it off the page's own
  // controls: the first free corner, or the edge tab when there is none.
  var autoTucked = false;
  function avoidPageControls() {
    if (MODE !== "dock" || dockChosen) return;
    if (dockTucked && !autoTucked) return;
    if (dock.classList.contains("is-dragging")) return;
    if (panel.classList.contains("is-open")) return;
    // Measured, not assumed: the dock has to be laid out to know its size.
    if (dockTucked) {
      dockTucked = false;
      placeDock();
    }
    var order = ["br", "bl", "tr", "tl"];
    var free = "";
    for (var i = 0; i < order.length && !free; i++)
      if (!cornerBusy(order[i])) free = order[i];
    autoTucked = !free;
    if (!free) dockTucked = true;
    else dockAt = free;
    placeDock();
  }

  // ---- the bar (host mode) ----
  var colEl = null; // the comments column beside the frame
  var frame = null;
  var metaEl = null;
  var versionLabel = ""; // members: "v3 of 5"
  var frameHeight = 0; // the page's full height, for printing
  var helloSinceLoad = false;
  var GATE_LABEL = {
    public: "Anyone with the link",
    email: "Anyone who leaves an email",
    verified_email: "Anyone who verifies their email",
    allowlist: "Only people you add",
  };
  function renderMeta() {
    if (!metaEl) return;
    var when = CFG.publishedAt ? "published " + agoLabel(CFG.publishedAt) : "";
    var text = versionLabel
      ? versionLabel + (when ? " · " + when : "")
      : when.charAt(0).toUpperCase() + when.slice(1);
    metaEl.textContent = text;
    metaEl.hidden = !text;
  }
  // Members see who can open the page, one click from changing it.
  function mountAccessChip() {
    var label = GATE_LABEL[CFG.gateLevel];
    if (!label || !metaEl) return;
    var chip = el("a", "au-bar-chip");
    chip.appendChild(icon("lock"));
    chip.appendChild(el("span", "", label));
    chip.href = shareUrl;
    chip.target = "_blank";
    chip.rel = "noopener noreferrer";
    chip.title = "Who can open this. Change it in Share.";
    chip.onclick = openShare;
    metaEl.parentNode.appendChild(chip);
  }
  function mountBar() {
    var barHost = document.getElementById("au-bar");
    colEl = document.getElementById("au-col");
    frame = document.getElementById("au-frame");
    var bar = el("div", "au-bar");
    var id = el("div", "au-bar-id");
    var brand = el("span", "au-bar-mark");
    brand.innerHTML = ICON.brand;
    var title = el("span", "au-bar-title", String(CFG.title || ""));
    title.title = String(CFG.title || "");
    metaEl = el("span", "au-bar-meta", "");
    id.appendChild(brand);
    id.appendChild(title);
    id.appendChild(metaEl);
    bar.appendChild(id);
    bar.appendChild(controls);
    barHost.classList.add("au-root");
    barHost.appendChild(bar);
    colEl.className = "au-root au-col";
    try {
      if (localStorage.getItem("au_col_side") === "left") colSide = "left";
    } catch (e) {}
    colEl.classList.toggle("at-left", colSide === "left");
    colEl.appendChild(panel);
    mountColSize();
    root.appendChild(banner);
    root.appendChild(menu);
    [banner, menu].forEach(popover);
    renderMeta();
    setInterval(renderMeta, 60000);
    addEventListener("message", onFrameMessage);
    // A page with no copy of the widget (a PDF, an image): follow it anyway
    // where the browser lets us read the frame's address.
    frame.addEventListener("load", function () {
      // A page that carries the widget says hello before it finishes
      // loading. Silence means this document has none, whatever the last
      // one said (its goodbye is not guaranteed to arrive).
      var spoke = helloSinceLoad;
      helloSinceLoad = false;
      if (spoke) return;
      pageReady = false;
      try {
        var l = frame.contentWindow.location;
        var doc = frame.contentDocument;
        if (
          onFrameNav({
            path: l.pathname,
            search: l.search,
            hash: l.hash,
            title: doc ? doc.title : "",
          })
        ) {
          renderList(allComments);
          renderPins();
        }
      } catch (e) {}
    });
    // Printing means the page, not the bar around it.
    addEventListener("keydown", function (e) {
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        String(e.key).toLowerCase() === "p"
      ) {
        e.preventDefault();
        printPage();
      }
    });
    // The browser's own Print prints this document: give the frame the
    // page's full height for the duration (shell CSS does the rest).
    addEventListener("beforeprint", function () {
      if (frameHeight > 0) frame.style.height = frameHeight + "px";
    });
    addEventListener("afterprint", function () {
      frame.style.height = "";
    });
  }
  function printPage() {
    try {
      frame.contentWindow.focus();
      frame.contentWindow.print();
    } catch (e) {
      toPage("print");
    }
  }

  // ---- host <-> page ----
  // Messages are {au:1, key, type, ...}. Each end checks who is speaking
  // (the window and its origin) and which artifact it speaks for.
  function postDown(type, d) {
    var m = { au: 1, key: artifactKey, type: type };
    for (var k in d || {}) m[k] = d[k];
    try {
      frame.contentWindow.postMessage(m, frameOrigin);
    } catch (e) {}
  }
  function navigateFrame(path) {
    pageReady = false;
    try {
      frame.contentWindow.location.href = path;
    } catch (e) {
      frame.src = path;
    }
  }
  function part(v, lead) {
    v = typeof v === "string" ? v : "";
    return v.charAt(0) === lead ? v : "";
  }
  // The frame moved: make the tab's address and title say so, so a reload or
  // a copied link lands on the same page. True when the page itself changed.
  function onFrameNav(d) {
    var path = part(d.path, "/");
    if (!basePath || path.indexOf(basePath) !== 0) return false;
    var moved = !samePath(path, framePath);
    framePath = path;
    var url = path + part(d.search, "?") + part(d.hash, "#");
    if (url !== location.pathname + location.search + location.hash) {
      try {
        history.replaceState(history.state, "", url);
      } catch (e) {}
    }
    document.title =
      (typeof d.title === "string" && d.title) || String(CFG.title || "");
    return moved;
  }
  // The bar sends the tab on itself. Said out loud (`sentOn`) so the check
  // for a page that refuses framing does not count these as its loop.
  var sentOn = false;
  function startOver(url) {
    var k = "au_over_" + artifactKey;
    try {
      var last = JSON.parse(sessionStorage.getItem(k) || "null");
      if (last && last.u === url && Date.now() - last.t < 10000) return false;
      sessionStorage.setItem(k, JSON.stringify({ u: url, t: Date.now() }));
    } catch (e) {
      return false;
    }
    sentOn = true;
    location.replace(url);
    return true;
  }
  function onFrameMessage(e) {
    if (!frame || e.source !== frame.contentWindow || e.origin !== frameOrigin)
      return;
    var m = e.data;
    if (!m || m.au !== 1 || typeof m.type !== "string") return;
    if (m.type === "hello") {
      var to = part(m.path, "/");
      var there =
        to && to.charAt(1) !== "/" && to.indexOf("\\") < 0
          ? to + part(m.search, "?") + part(m.hash, "#")
          : "";
      // Another artifact's page ended up in this frame: give it its own tab.
      if (m.key !== artifactKey) {
        if (there) {
          sentOn = true;
          location.replace(there);
        }
        return;
      }
      // Another version of this one (the old version's "Open current", a
      // link in the page, a publish since this bar was drawn): the bar and
      // the comments would describe the wrong version, so the tab starts
      // over at the page's address. Once per address, never in a loop.
      if (
        there &&
        versionId &&
        typeof m.version === "string" &&
        m.version &&
        m.version !== versionId &&
        startOver(there)
      )
        return;
      pageReady = true;
      helloSinceLoad = true;
      postDown("welcome");
      onFrameNav(m);
      frameHeight = Number(m.height) || 0;
      onPageReady();
      return;
    }
    if (m.key !== artifactKey || !pageReady) return;
    if (m.type === "nav") {
      if (onFrameNav(m)) {
        renderList(allComments);
        renderPins();
      }
    } else if (m.type === "bye") pageReady = false;
    else if (m.type === "height") frameHeight = Number(m.height) || 0;
    else uiEvent(m.type, m);
  }
  // A new document in the frame knows nothing: tell it everything again.
  function onPageReady() {
    placeCol();
    health = {};
    renderList(allComments);
    renderPins();
    if (selecting) postDown("pick", { on: true });
    if (pendingFocus !== null) {
      var c = commentById(pendingFocus);
      pendingFocus = null;
      var t = c && parse(c.target_json);
      // Only when the frame is on the comment's page: never navigate twice.
      if (c && t && (!t.path || samePath(t.path, currentPath())))
        focusComment(c);
    } else markSync();
  }

  // ---- inside the frame ----
  var welcomed = false;
  function postUp(type, d) {
    if (!welcomed && type !== "hello") return;
    var m = { au: 1, key: artifactKey, type: type };
    for (var k in d || {}) m[k] = d[k];
    try {
      window.parent.postMessage(m, shellOrigin);
    } catch (e) {}
  }
  function docHeight() {
    var de = document.documentElement,
      b = document.body;
    return Math.max(de ? de.scrollHeight : 0, b ? b.scrollHeight : 0);
  }
  function pageInfo() {
    return {
      path: location.pathname,
      search: location.search,
      hash: location.hash,
      title: document.title,
      height: docHeight(),
      version: versionId,
    };
  }
  // A link that leaves the artifact leaves the frame too: most sites refuse
  // to load inside one, and the bar should not sit over somebody else's page.
  function outbound(e) {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var n = (e.composedPath && e.composedPath()[0]) || e.target;
    var a = n && n.closest ? n.closest("a[href]") : null;
    if (!a || a.hasAttribute("download")) return;
    var tgt = String(a.getAttribute("target") || "").toLowerCase();
    if (tgt && tgt !== "_self") return;
    var u;
    try {
      u = new URL(a.getAttribute("href"), document.baseURI);
    } catch (x) {
      return;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return;
    if (
      u.origin === location.origin &&
      basePath &&
      u.pathname.indexOf(basePath) === 0
    )
      return;
    a.setAttribute("target", "_top");
  }
  function runPageAgent() {
    addEventListener("message", function (e) {
      if (e.source !== window.parent || e.origin !== shellOrigin) return;
      var m = e.data;
      if (!m || m.au !== 1 || m.key !== artifactKey) return;
      if (typeof m.type !== "string") return;
      if (m.type === "welcome") welcomed = true;
      else if (welcomed) pageCommand(m.type, m);
    });
    // The shell listens before it starts the frame; the repeats cover a
    // shell that was slow to wake. Unanswered, this copy stays silent.
    function hello() {
      if (!welcomed) postUp("hello", pageInfo());
    }
    hello();
    setTimeout(hello, 400);
    setTimeout(hello, 1500);
    // Back from the back/forward cache: the shell forgot this page.
    addEventListener("pageshow", function (e) {
      if (!e.persisted) return;
      welcomed = false;
      hello();
    });
    addEventListener("pagehide", function () {
      postUp("bye");
    });
    function nav() {
      postUp("nav", pageInfo());
    }
    addEventListener("hashchange", nav);
    addEventListener("popstate", nav);
    // Client-side routers move without loading a page.
    ["pushState", "replaceState"].forEach(function (name) {
      var orig = history[name];
      if (typeof orig !== "function") return;
      history[name] = function () {
        var out = orig.apply(this, arguments);
        setTimeout(nav, 0);
        return out;
      };
    });
    var titleNode = document.querySelector("title");
    if (titleNode && window.MutationObserver)
      new MutationObserver(nav).observe(titleNode, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    var lastHeight = 0,
      heightTimer = null;
    function height() {
      clearTimeout(heightTimer);
      heightTimer = setTimeout(function () {
        var h = docHeight();
        if (h === lastHeight) return;
        lastHeight = h;
        postUp("height", { height: h });
      }, 500);
    }
    if (window.ResizeObserver)
      new ResizeObserver(height).observe(document.documentElement);
    addEventListener("load", height);
    document.addEventListener("click", outbound, true);
    // Ctrl/Cmd+P prints this page rather than the bar around it, unless the
    // page handles the shortcut itself.
    addEventListener("keydown", function (e) {
      if (e.defaultPrevented) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        String(e.key).toLowerCase() === "p"
      ) {
        e.preventDefault();
        window.print();
      }
    });
    keepHostLast(null);
  }

  // ---- start ----
  if (MODE === "host") {
    // A page that refuses to be framed sends the tab to its own address,
    // which is this shell again, forever. Told apart from a person, and from
    // a script reopening the link, by what only that loop does: a script on
    // this origin sent the tab here with nobody asking (the server sees that
    // in the request and says so, `scripted`), it is not a reload, the last
    // shell left seconds ago, nobody touched it and it did not send the tab
    // on itself (see startOver). Three of those in a row and the server is
    // asked to stop framing this artifact for a while (see BARE_COOKIE in
    // shell.ts). Speed is not the signal: over a real network each turn of
    // the loop takes a second.
    try {
      var loopKey = "au_shell_" + artifactKey;
      var last = JSON.parse(sessionStorage.getItem(loopKey) || "null");
      var entry = performance.getEntriesByType
        ? performance.getEntriesByType("navigation")[0]
        : null;
      var bounces =
        last &&
        CFG.scripted === true &&
        (!entry || entry.type === "navigate") &&
        !last.touched &&
        Date.now() - last.t < 10000
          ? (last.n || 0) + 1
          : 0;
      if (bounces >= 3 && basePath) {
        sessionStorage.removeItem(loopKey);
        document.cookie =
          "au_bare=1; Path=" +
          basePath +
          "; Max-Age=1800; Secure; SameSite=Lax";
        location.reload();
        return;
      }
      addEventListener("pagehide", function () {
        var ua = navigator.userActivation;
        try {
          sessionStorage.setItem(
            loopKey,
            JSON.stringify({
              t: Date.now(),
              n: bounces,
              touched: sentOn || !!(ua && ua.hasBeenActive),
            }),
          );
        } catch (e) {}
      });
    } catch (e) {}
    mountBar();
  } else {
    dock.appendChild(grip);
    dock.appendChild(controls);
    root.appendChild(banner);
    root.appendChild(panel);
    root.appendChild(dock);
    root.appendChild(tab);
    root.appendChild(menu);
    [dock, tab, panel, banner, menu].forEach(popover);
    if (MODE === "dock") {
      panel.classList.add("au-pop");
      mountColSize();
      // A panel the reader moved grows downward: keep all of it on screen.
      if (typeof ResizeObserver === "function")
        new ResizeObserver(function () {
          if (!panel.style.left || mobileSheet()) return;
          var r = panel.getBoundingClientRect();
          var pos = clampPanelPos(r.left, r.top);
          if (pos.x !== r.left || pos.y !== r.top) applyPanelPos(pos);
        }).observe(panel);
    }
    placeDock();
    keepHostLast(promoteAll);
    // Twice: once early, once after late-mounting app chrome has settled.
    setTimeout(avoidPageControls, 300);
    addEventListener("load", function () {
      setTimeout(avoidPageControls, 800);
    });
  }

  mountShare();
  renderTarget();
  loadOutbox();
  // prime the count even while the panel is closed.
  load();
  // resume any unsent comments from a previous page view.
  drain();
  handleDeepLink();
  // Members see which version this is in the bar without opening the panel.
  if (MODE === "host" && shareUrl) loadVersions();

  function STYLES() {
    return [
      // :host on the artifact's page (shadow root); .au-root in the shell.
      ':host,.au-root{font:13px ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#17201d;letter-spacing:0;line-height:1.4}',
      "*{box-sizing:border-box}",
      // The hidden attribute must always win: several containers set their
      // own display (flex/grid), which silently overrides the UA default and
      // once left a dead, href-less "Report abuse" link visible.
      "[hidden]{display:none!important}",
      "button{font:inherit;color:inherit}",
      "[popover]{position:fixed;inset:auto;margin:0;padding:0;border:0;overflow:visible;background:transparent;width:auto;height:auto;max-width:none;max-height:none}",
      ".au-badge{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#f3a712;color:#231a00;font-size:11px;font-weight:800;display:inline-flex;align-items:center;justify-content:center}",
      // ---- the controls, shared by the bar and the dock ----
      ".au-ic{display:inline-flex;flex:none}",
      ".au-ic svg{width:16px;height:16px;display:block;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}",
      ".au-controls{display:flex;align-items:center;gap:4px;flex:none}",
      ".au-cbtn{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;font-weight:600;white-space:nowrap;text-decoration:none;cursor:pointer}",
      ".au-cbtn.is-icon{width:30px;padding:0;justify-content:center}",
      ".au-cbtn.is-icon .au-cbtn-label{display:none}",
      ".au-cbtn:active{transform:translateY(1px)}",
      ".au-cbtn:focus-visible,.au-tab:focus-visible,.au-bar-chip:focus-visible,.au-menu-item:focus-visible{outline:2px solid #2a7d82;outline-offset:1px}",
      // ---- the bar (shell) ----
      ".au-bar{display:flex;align-items:center;gap:10px;height:43px;padding:0 10px 0 12px;min-width:0;color:#12383b}",
      ".au-bar-id{display:flex;align-items:center;gap:9px;min-width:0;flex:1 1 auto}",
      ".au-bar-mark{display:inline-flex;flex:none}",
      ".au-bar-mark svg{width:20px;height:20px;display:block;fill:none;stroke-linecap:round}",
      ".au-bar-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650;color:#17201d}",
      ".au-bar-meta{flex:none;white-space:nowrap;color:#5c6b66}",
      ".au-bar-chip{display:inline-flex;align-items:center;gap:5px;flex:none;height:26px;padding:0 9px 0 7px;border:1px solid #c9d5d1;border-radius:13px;background:#fafcfb;color:#3a4a45;white-space:nowrap;text-decoration:none}",
      ".au-bar-chip:hover{border-color:#9fb4ae;background:#fff}",
      ".au-bar-chip .au-ic svg{width:14px;height:14px}",
      ".au-bar .au-cbtn:hover{background:#dfe8e5}",
      ".au-bar .au-cbtn-comments{background:#12383b;color:#fff;padding:0 11px}",
      ".au-bar .au-cbtn-comments:hover{background:#0e2d30}",
      '.au-bar .au-cbtn-comments[aria-expanded="true"]{background:#0c585b}',
      '.au-bar .au-cbtn-more[aria-expanded="true"]{background:#dfe8e5}',
      // The comments panel floats over the right of the page; the page keeps
      // its width. `right` is set in placeCol to clear the page's scrollbar.
      // It is as tall as what is in it, up to a default the reader can change
      // by dragging the bottom edge (.is-sized, --au-col-h).
      ".au-col{display:none;position:absolute;top:8px;right:8px;z-index:5;flex-direction:column;width:min(420px,calc(100% - 16px));max-height:min(560px,calc(100% - 16px));min-width:0;background:#fff;border:1px solid #c2cfcb;border-radius:12px;box-shadow:0 14px 40px rgba(8,30,32,.22),0 2px 6px rgba(8,30,32,.08);overflow:hidden;transition:transform .2s ease}",
      ".au-col.is-open{display:flex}",
      ".au-col.is-sized{height:var(--au-col-h);max-height:calc(100% - 16px)}",
      ".au-col .au-panel{position:relative;inset:auto;display:flex;flex:1 1 auto;width:100%;height:auto;min-height:0;max-height:none;border:0;border-radius:0;box-shadow:none;z-index:auto}",
      ".au-col .au-list{min-height:0}",
      // The bottom edge is the handle.
      ".au-col-size{flex:0 0 11px;display:flex;align-items:center;justify-content:center;border-top:1px solid #eef2f1;background:#fafcfb;cursor:ns-resize;touch-action:none}",
      '.au-col-size:before{content:"";width:36px;height:3px;border-radius:2px;background:#c2cfcb}',
      ".au-col-size:hover:before,.au-col-size:focus-visible:before{background:#5f7a74}",
      ".au-col-size:focus-visible{outline:2px solid #0c585b;outline-offset:-2px}",
      ".au-col.is-aside .au-col-size{visibility:hidden}",
      // The dock's panel (.au-pop): beside the dock, in its corner, and as
      // tall as what is in it, up to the same default as under the bar. Above
      // a dock in a bottom corner it grows upward and its handle is on top.
      "@media (min-width:641px){.au-panel.au-pop{height:auto;max-height:min(560px,calc(100dvh - 88px))}.au-pop.is-sized{height:var(--au-col-h);max-height:calc(100dvh - 88px)}.au-pop .au-list{min-height:0}.au-pop.by-br{top:auto;bottom:70px;right:18px;left:auto}.au-pop.by-bl{top:auto;bottom:70px;left:18px;right:auto}.au-pop.by-tr{top:70px;right:18px;left:auto}.au-pop.by-tl{top:70px;left:18px;right:auto}.au-pop.by-br .au-col-size,.au-pop.by-bl .au-col-size{order:-1;border-top:0;border-bottom:1px solid #eef2f1}}",
      // The hand-off is a few lines: the card shows only that, at its own
      // height. The same for the card under the bar and the dock's panel.
      "@media (min-width:641px){" +
        agentCardCss(".au-col") +
        agentCardCss(".au-pop") +
        "}",
      // Stepped aside: a strip on the edge that brings it back.
      ".au-col.is-aside{transform:translateX(calc(100% - 36px));border-color:#12383b}",
      ".au-col .au-col-back{display:none;position:absolute;inset:0;z-index:2;align-items:center;justify-content:flex-start;width:100%;padding:0;border:0;background:#12383b;color:#fff;cursor:pointer}",
      ".au-col.is-aside .au-col-back{display:flex}",
      ".au-col .au-col-back:hover{background:#0e2d30}",
      ".au-col .au-col-back:focus-visible{outline:2px solid #d8ff4a;outline-offset:-4px}",
      ".au-col .au-col-tab{display:flex;flex-direction:column;align-items:center;gap:12px;width:36px}",
      ".au-col .au-col-tab svg{width:18px;height:18px}",
      ".au-col.at-left{left:8px;right:auto}",
      ".au-col.at-left.is-aside{transform:translateX(calc(-100% + 36px))}",
      ".au-col.at-left .au-col-back{justify-content:flex-end}",
      ".au-col.at-left .au-col-tab .au-ic:first-child svg{transform:rotate(180deg)}",
      // While the panel is dragged the frame must not swallow the pointer.
      ".au-dragging #au-frame{pointer-events:none}",
      ".au-dragging,.au-dragging *{user-select:none}",
      ".au-col .au-head{touch-action:none}",
      ".au-layer .au-banner{top:56px}",
      // ---- the dock (on the artifact's own page) ----
      ".au-dock{position:fixed;z-index:2147483647;display:flex;align-items:center;height:40px;padding:0 4px;border-radius:12px;background:#12383b;color:#fff;box-shadow:0 8px 24px rgba(8,30,32,.28),0 0 0 1px rgba(255,255,255,.16);touch-action:none;user-select:none;-webkit-user-select:none}",
      ".au-dock.at-br{right:18px;bottom:18px}",
      ".au-dock.at-bl{left:18px;bottom:18px}",
      ".au-dock.at-tr{right:18px;top:18px}",
      ".au-dock.at-tl{left:18px;top:18px}",
      ".au-dock.is-dragging{cursor:grabbing;box-shadow:0 14px 34px rgba(8,30,32,.36),0 0 0 1px rgba(255,255,255,.12)}",
      ".au-grip{display:flex;align-items:center;justify-content:center;flex:none;width:16px;height:32px;color:rgba(255,255,255,.4);cursor:grab}",
      ".au-grip svg{width:8px;height:16px;display:block}",
      ".au-dock .au-cbtn{height:32px;border-radius:8px}",
      '.au-dock .au-cbtn:hover,.au-dock .au-cbtn[aria-expanded="true"]{background:rgba(255,255,255,.14)}',
      ".au-dock .au-cbtn-more{color:rgba(255,255,255,.66)}",
      // A hairline between the groups: comments | share | agent, more.
      ".au-dock .au-cbtn-share,.au-dock .au-cbtn-agent{position:relative;margin-left:5px}",
      ".au-dock .au-cbtn-share::before,.au-dock .au-cbtn-agent::before{content:'';position:absolute;left:-5px;top:7px;width:1px;height:18px;background:rgba(255,255,255,.18)}",
      ".au-dock.is-compact .au-cbtn-agent{width:32px;padding:0;justify-content:center}",
      ".au-dock.is-compact .au-cbtn-agent .au-cbtn-label{display:none}",
      // Tucked: a small tab on the edge nearest the dock's corner.
      ".au-tab{position:fixed;z-index:2147483647;display:none;align-items:center;gap:5px;height:34px;padding:0 8px 0 9px;border:0;background:#12383b;color:#fff;box-shadow:0 6px 18px rgba(8,30,32,.25),0 0 0 1px rgba(255,255,255,.16);cursor:pointer}",
      ".au-tab.is-on{display:flex}",
      ".au-tab.at-br,.au-tab.at-tr{right:0;border-radius:9px 0 0 9px}",
      ".au-tab.at-bl,.au-tab.at-tl{left:0;border-radius:0 9px 9px 0}",
      ".au-tab.at-br,.au-tab.at-bl{bottom:96px}",
      ".au-tab.at-tr,.au-tab.at-tl{top:96px}",
      ".au-tab:hover{background:#0e2d30}",
      // ---- the menu behind "More" ----
      ".au-menu{position:fixed;z-index:2147483647;display:none;min-width:200px;padding:5px;background:#fff;color:#17201d;border:1px solid #c9d5d1;border-radius:10px;box-shadow:0 14px 40px rgba(8,30,32,.22)}",
      ".au-menu.is-on{display:block}",
      ".au-menu-item{display:flex;align-items:center;width:100%;min-height:34px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-weight:600;text-align:left;text-decoration:none;cursor:pointer}",
      ".au-menu-item:hover,.au-menu-item:focus-visible{background:#eef4f2}",
      ".au-menu-item.is-narrow{display:none}",
      // Height is viewport-proportional so the panel shrinks before it can
      // dominate short viewports (scaled Mac/Windows displays); max-height
      // guards the 320px floor on windows shorter than the floor itself.
      ".au-panel{display:none;position:fixed;right:18px;top:18px;z-index:2147483647;width:min(420px,calc(100vw - 36px));height:clamp(320px,78dvh,680px);max-height:calc(100vh - 36px);background:#fff;border:1px solid #cdd7d4;border-radius:10px;box-shadow:0 24px 70px rgba(0,0,0,.28);overflow:hidden;flex-direction:column}",
      ".au-panel.is-open{display:flex}",
      ".au-head{height:46px;flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #e2e8e6;padding:0 8px 0 14px;user-select:none;touch-action:none}",
      "@media (min-width:641px){.au-head{cursor:grab}.au-head:active{cursor:grabbing}}",
      ".au-title{font-weight:800}",
      ".au-tools{display:flex;gap:6px}",
      ".au-icon{border:0;background:#eef4f2;color:#24312d;border-radius:6px;min-width:32px;height:32px;cursor:pointer;font-size:14px}",
      ".au-icon:hover{background:#dfe9e6}",
      ".au-toolbar{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 8px;padding:10px 12px;border-bottom:1px solid #eef2f1}",
      ".au-dot{color:#b8c4bf}",
      ".au-scope{display:inline-flex;border:1px solid #cdd9d5;border-radius:7px;overflow:hidden}",
      ".au-seg{border:0;background:#fff;color:#3a4a45;padding:6px 10px;cursor:pointer;font-weight:700;white-space:nowrap}",
      ".au-seg.is-on{background:#12383b;color:#fff}",
      ".au-checks{display:inline-flex;align-items:center;gap:12px}",
      ".au-check{display:inline-flex;align-items:center;gap:6px;color:#52625d;font-weight:600;white-space:nowrap;line-height:1;align-self:center}",
      ".au-list{flex:1 1 auto;min-width:0;overflow-y:auto;overflow-x:hidden;padding:0;scrollbar-gutter:stable}",
      ".au-item.is-active{background:#fff7e6}",
      ".au-item.is-active.is-resolved{background:#fbf6ea}",
      ".au-empty{padding:18px 14px}",
      ".au-item{border-bottom:1px solid #eef1f0;background:#fff}",
      ".au-item:last-child{border-bottom:0}",
      ".au-item.is-resolved{background:#fbfcfb}",
      ".au-comment{display:grid;gap:7px;padding:12px 14px}",
      ".au-reply{display:grid;gap:6px}",
      ".au-comment-main{display:block;width:100%;min-width:0;text-align:left;border:0;background:transparent;color:inherit;padding:0;cursor:pointer}",
      ".au-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;line-height:1.3;color:#4e5d58;margin-bottom:2px}",
      ".au-page{background:#eaf2f0;color:#0f5a5e;font-weight:800;border-radius:4px;padding:1px 6px}",
      ".au-target-label,.au-email{min-width:0;overflow-wrap:anywhere;word-break:break-word}",
      ".au-target-label{color:#1f5d61;font-weight:700}",
      ".au-email{color:#5c6b66}",
      ".au-state{font-weight:800;color:#0f6b6f;margin-left:auto}",
      ".au-textline{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;line-height:1.42;color:#17201d}",
      ".au-item.is-resolved .au-textline{color:#61716c}",
      ".au-comment-actions,.au-reply-actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap}",
      ".au-link{border:0;background:transparent;color:#0f6b6f;font-weight:800;padding:3px 7px;margin:0 -3px;border-radius:6px;cursor:pointer;transition:background .12s}",
      ".au-link:hover{background:#e6f1f0;text-decoration:underline}",
      ".au-link:active{background:#d6e8e6}",
      ".au-locate{color:#0c585b}",
      ".au-reanchor{color:#a3271f}",
      ".au-replies{display:grid;gap:8px;margin:0 14px 12px;padding-left:10px;border-left:2px solid #dfe8e5}",
      ".au-replybox{display:none;margin:0 14px 12px;gap:7px;min-width:0}",
      ".au-replybox.is-open{display:grid}",
      ".au-new{flex:0 0 auto;margin:10px 12px 14px;border:1px dashed #b9c7c2;background:#f6faf9;color:#0f6b6f;border-radius:8px;padding:11px;cursor:pointer;font-weight:800}",
      ".au-composer{display:none;flex:0 0 auto;border-top:1px solid #e2e8e6;padding:12px;gap:10px;background:#fafcfb;min-width:0}",
      ".au-composer.is-open{display:grid}",
      ".au-action{border:1px solid #becbc7;background:#fff;border-radius:6px;padding:8px 10px;cursor:pointer;font-weight:700;color:#3a4a45}",
      ".au-action:hover{background:#eef5f3;border-color:#9fb4ae}",
      '.au-action[aria-pressed="true"]{border-color:#0f6b6f;color:#0c585b;background:#e2f1ef}',
      ".au-selectbar{display:none;align-items:center;justify-content:space-between;gap:8px;background:#e6f1f0;color:#0c585b;font-weight:700;font-size:12px;border-radius:6px;padding:7px 4px 7px 10px}",
      ".au-selectbar.is-on{display:flex}",
      ".au-targetrow{display:flex;align-items:center;min-width:0;max-width:100%;min-height:22px}",
      ".au-targetrow.is-empty{cursor:pointer;border-radius:6px}",
      ".au-targetrow.is-empty:hover .au-muted{color:#0c585b}",
      ".au-targetrow .au-muted{font-size:12px}",
      ".au-tpill{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;background:#e2f1ef;color:#0c585b;font-weight:800;font-size:12px;border-radius:999px;padding:3px 4px 3px 10px}",
      ".au-tpill-label{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".au-tpill-x{border:0;background:transparent;color:#0c585b;font-size:11px;border-radius:999px;min-width:20px;height:20px;flex:0 0 20px;cursor:pointer}",
      ".au-tpill-x:hover{background:#cfe6e3}",
      ".au-text{width:100%;min-width:0;max-width:100%;max-height:min(240px,32dvh);border:1px solid #c9d5d1;border-radius:6px;padding:9px 10px;overflow-x:hidden;overflow-y:hidden;resize:none;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;min-height:76px;font:inherit}",
      ".au-smalltext{min-height:54px;max-height:min(180px,26dvh)}",
      ".au-composer-actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap;min-width:0}",
      ".au-composer.is-posting .au-text[data-body]{opacity:.62;background:#eef4f2;transition:opacity .15s,background-color .15s}",
      ".au-composer.is-posting .au-main-actions>:not([data-send]),.au-composer.is-posting .au-targetrow{opacity:.45;pointer-events:none}",
      ".au-emailgate{display:none;flex-direction:column;gap:8px}",
      ".au-emailgate.is-on{display:flex}",
      ".au-emailgate-copy{margin:0;color:#3a4a45;font-weight:600}",
      // Email step: ONE live form. The draft dims for context; every other
      // composer control hides so no second button row competes.
      ".au-composer.is-email .au-selectbar,.au-composer.is-email .au-targetrow,.au-composer.is-email .au-main-actions{display:none}",
      ".au-composer.is-email .au-text[data-body]{opacity:.55;min-height:44px}",
      ".au-composer.is-email .au-as{display:none}",
      ".au-emailinput{width:100%;border:1px solid #c9d5d1;border-radius:6px;padding:9px 10px;font:inherit;height:40px}",
      ".au-abusebox{display:none;flex:0 0 auto;border-top:1px solid #eef2f1;padding:10px 12px;background:#fffdf4;gap:6px}",
      ".au-abusebox.is-on{display:grid}",
      ".au-abusebox strong{font-size:12px;color:#52625d}",
      ".au-abuse-line{margin:0;font-size:12px;color:#3a4a45}",
      ".au-abuse-mail{color:#0c585b;font-weight:700}",
      ".au-foot{flex:0 0 auto;min-height:44px;border-top:1px solid #eef2f1;padding:0 10px max(0px,env(safe-area-inset-bottom));display:flex;justify-content:flex-end;align-items:center;gap:12px;background:#fafcfb}",
      ".au-report{min-height:44px;padding:0 4px;display:inline-flex;align-items:center;color:#52625d;font-size:13px;font-weight:700;text-decoration:none}",
      ".au-report:hover{text-decoration:underline;color:#0f6b6f}",
      ".au-own{margin-right:auto;min-height:44px;padding:0 4px;display:inline-flex;align-items:center;color:#0f6b6f;font-size:13px;font-weight:700;text-decoration:none;white-space:nowrap}",
      ".au-own[hidden]{display:none}",
      ".au-own:hover{text-decoration:underline}",
      ".au-agent{position:absolute;left:0;right:0;top:46px;bottom:0;display:none;flex-direction:column;gap:10px;padding:12px;background:#fff;z-index:2}",
      ".au-agent.is-open{display:flex}",
      ".au-agent-head{display:flex;align-items:center;justify-content:space-between;font-weight:800}",
      ".au-agent-prompt{flex:1 1 auto;min-height:0;max-height:none;overflow:auto;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;resize:none;color:#1b2420}",
      ".au-send{border:0;background:#0f6b6f;color:#fff;border-radius:6px;padding:9px 13px;font-weight:800;cursor:pointer}",
      ".au-send[data-send]{min-width:112px}",
      ".au-muted{color:#5c6b66}",
      ".au-text::placeholder,.au-emailinput::placeholder{color:#5c6b66}",
      ".au-mark,.au-hover{position:fixed;display:none;pointer-events:none;z-index:2147483646;border:2px solid #f3a712;border-radius:6px;box-shadow:0 0 0 9999px rgba(18,56,59,.04)}",
      ".au-hover{border:2px solid #0f6b6f;background:rgba(15,107,111,.12);box-shadow:0 0 0 9999px rgba(18,56,59,.16);transition:top .04s linear,left .04s linear,width .04s linear,height .04s linear}",
      ".au-hover-tip{position:fixed;display:none;z-index:2147483647;pointer-events:none;background:#0f6b6f;color:#fff;font-weight:800;font-size:11px;line-height:1;padding:5px 7px;border-radius:5px;box-shadow:0 6px 16px rgba(0,0,0,.25);max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".au-ghost{position:fixed;display:none;pointer-events:none;z-index:2147483646;border:2px dashed #f3a712;border-radius:6px;background:rgba(243,167,18,.08);box-shadow:0 0 0 9999px rgba(18,56,59,.12)}",
      ".au-ghost-label{position:absolute;left:0;top:-22px;background:#b26b00;color:#fff;font-size:11px;font-weight:800;padding:3px 7px;border-radius:5px;white-space:nowrap}",
      ".au-chip{font-weight:800;border-radius:4px;padding:1px 6px}",
      ".au-anchor-missing{background:#fdeaea;color:#a3271f}",
      ".au-anchor-hidden{background:#eef1f0;color:#5a6c66}",
      ".au-chip-agent{background:#e9e6fb;color:#4b3aa6}",
      ".au-chip-team{background:#dff1ec;color:#0f5c4f}",
      ".au-as{font-size:12px;color:#5c6b66;display:flex;flex-wrap:wrap;gap:4px 6px;align-items:center;min-width:0}",
      ".au-as[hidden]{display:none}",
      ".au-as-name{color:#1b2429;font-weight:700;overflow-wrap:anywhere}",
      ".au-as-edit{display:flex;gap:10px;align-items:center;width:100%;min-width:0}",
      ".au-composer.is-naming .au-main-actions{display:none}",
      ".au-nameinput{flex:1;min-width:0;border:1px solid #c9d5d1;border-radius:6px;padding:7px 9px;font:inherit;font-size:13px;height:34px}",
      ".au-as-note{width:100%;font-size:12px;color:#5c6b66}",
      ".au-as-note.is-error{color:#9e2f2f}",
      ".au-presence{flex:0 0 auto;display:flex;align-items:center;gap:7px;padding:6px 12px;font-size:11px;font-weight:600;color:#5c6b66;background:#fafcfb;border-bottom:1px solid #eef2f1}",
      ".au-presence::before{content:'';width:8px;height:8px;border-radius:50%;background:#b8c4bf;flex:0 0 8px}",
      ".au-versions{flex:0 0 auto;border-bottom:1px solid #eef2f1;background:#fafcfb}",
      ".au-versions-toggle{width:100%;display:flex;align-items:center;gap:7px;padding:6px 12px;margin:0;font:inherit;font-size:11px;font-weight:600;color:#5c6b66;background:none;border:0;text-align:left;cursor:pointer}",
      ".au-versions-toggle:hover{color:#0c585b}",
      ".au-versions-caret{display:inline-block;width:10px;transition:transform .15s}",
      ".au-versions-toggle.is-open .au-versions-caret{transform:rotate(90deg)}",
      ".au-versions-list{list-style:none;margin:0;padding:0 12px 8px;max-height:220px;overflow-y:auto}",
      ".au-version{display:flex;flex-wrap:wrap;gap:2px 8px;align-items:baseline;padding:5px 6px;border-top:1px solid #eef2f1;font-size:12px;border-radius:4px}",
      ".au-version.is-viewing{background:#eef5f1}",
      ".au-version-link{font-weight:800;color:#0c585b;text-decoration:none}",
      ".au-version-link:hover{text-decoration:underline}",
      ".au-version-meta{color:#5c6b66}",
      ".au-version-note{flex-basis:100%;color:#1f2a27;font-size:12px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}",
      ".au-version-detail{flex-basis:100%;color:#5c6b66;font-size:11px}",
      ".au-presence.is-watching{color:#0f6b3f}",
      ".au-privacy{flex:0 0 auto;display:flex;align-items:flex-start;gap:7px;padding:6px 12px;font-size:11px;font-weight:600;line-height:1.4;color:#3d4f6b;background:#f5f7fb;border-bottom:1px solid #eef2f1}",
      ".au-privacy::before{content:'';width:8px;height:8px;margin-top:3px;border-radius:2px;background:#6b7fa3;flex:0 0 8px}",
      ".au-presence.is-watching::before{background:#22a35f;box-shadow:0 0 0 3px rgba(34,163,95,.18)}",
      ".au-item.is-pending{background:#fbfdfc}",
      "@keyframes au-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}",
      "@keyframes au-flash{0%{background:#dff0e8}100%{background:#fbfdfc}}",
      ".au-item.is-pending.au-enter{animation:au-in .25s ease-out,au-flash 1.1s ease-out}",
      ".au-reply.is-pending.au-enter{animation:au-in .25s ease-out}",
      ".au-reply.is-pending{opacity:.85}",
      ".au-chip-sending{background:#eef4f2;color:#33504a}",
      ".au-chip-failed{background:#fdeaea;color:#a3271f}",
      ".au-chip-auth{background:#fff3d6;color:#8a5b00}",
      ".au-pin{position:fixed;display:none;align-items:center;justify-content:center;z-index:2147483646;min-width:22px;height:22px;padding:0 5px;border:2px solid #fff;border-radius:11px;background:#12686d;color:#fff;font-size:12px;font-weight:800;cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,.3);pointer-events:auto}",
      ".au-pin:hover{background:#0c585b;transform:scale(1.08)}",
      "button:focus-visible,input:focus-visible{outline:2px solid #2a7d82;outline-offset:1px}",
      ".au-icon:active{background:#cfdedb}",
      ".au-seg:hover:not(.is-on){background:#eef4f2}",
      ".au-action:hover{background:#eef5f3;border-color:#9fb4ae}",
      ".au-action:active{background:#e3eeec}",
      ".au-send:hover{background:#0c585b}",
      ".au-send:active{transform:translateY(1px)}",
      ".au-send:disabled,.au-send.is-busy{opacity:.65;cursor:default}",
      ".au-link:disabled,.au-link.is-busy{opacity:.6;cursor:default;text-decoration:none}",
      ".au-new:hover{background:#eef6f4;border-color:#9fb4ae}",
      ".au-item:hover:not(.is-active){background:#f7faf9}",
      ".au-comment-main:hover .au-textline{color:#0c4f53}",
      ".au-loadbar{flex:0 0 auto;height:2px;background:transparent;overflow:hidden}",
      ".au-panel.is-busy .au-loadbar{background:linear-gradient(90deg,transparent,#0f6b6f,transparent);background-size:40% 100%;background-repeat:no-repeat;animation:au-load 1s linear infinite}",
      "@keyframes au-load{0%{background-position:-40% 0}100%{background-position:140% 0}}",
      ".au-skel{padding:12px 14px;border-bottom:1px solid #eef1f0;display:grid;gap:8px}",
      ".au-skel-line{height:10px;border-radius:5px;background:linear-gradient(90deg,#eef2f1 25%,#e2e9e7 37%,#eef2f1 63%);background-size:400% 100%;animation:au-shimmer 1.2s ease-in-out infinite}",
      ".au-skel-meta{width:42%;height:8px}",
      ".au-skel-a{width:92%}",
      ".au-skel-b{width:68%}",
      "@keyframes au-shimmer{0%{background-position:100% 0}100%{background-position:0 0}}",
      "@keyframes au-pulse{0%{box-shadow:0 0 0 0 rgba(243,167,18,.55),0 0 0 9999px rgba(18,56,59,.04)}100%{box-shadow:0 0 0 12px rgba(243,167,18,0),0 0 0 9999px rgba(18,56,59,.04)}}",
      ".au-mark.au-pulse{animation:au-pulse .7s ease-out 1}",
      ".au-banner{position:fixed;left:24px;top:16px;z-index:2147483647;display:none;align-items:center;gap:12px;background:#12383b;color:#fff;border-radius:999px;padding:9px 9px 9px 16px;box-shadow:0 12px 30px rgba(0,0,0,.28);max-width:min(420px,calc(100vw - 48px))}",
      ".au-banner.is-on{display:flex}",
      ".au-banner-text{font-weight:700}",
      ".au-banner-cancel{border:0;background:rgba(255,255,255,.16);color:#fff;border-radius:999px;padding:6px 12px;font-weight:800;cursor:pointer}",
      ".au-toast{position:fixed;left:50%;bottom:74px;transform:translateX(-50%) translateY(8px);z-index:2147483647;background:#1b2420;color:#fff;border-radius:8px;padding:10px 14px;font-weight:700;box-shadow:0 12px 30px rgba(0,0,0,.3);opacity:0;pointer-events:none;transition:opacity .18s,transform .18s}",
      ".au-toast.is-on{opacity:1;transform:translateX(-50%) translateY(0)}",
      // Mobile: the panel becomes a bottom sheet (dvh keeps it above the keyboard).
      // Mobile bottom sheet. No fake drag handle (no drag gesture exists), the
      // toolbar wraps deliberately, and link actions get real touch targets.
      "@media (max-width:640px){.au-panel{left:0;right:0;bottom:0;top:auto;width:100%;height:82dvh;max-height:82dvh;border-radius:16px 16px 0 0;border-bottom:0}.au-head{padding-top:6px}.au-banner{left:8px;right:8px;max-width:none}.au-toolbar{flex-wrap:wrap;row-gap:6px}.au-scope{flex:0 0 auto}.au-link{min-height:44px;display:inline-flex;align-items:center;padding:0 10px}.au-icon{min-width:44px;height:44px}.au-seg{padding:10px 12px}" +
        // The dock keeps its icons and the count; names live in the labels.
        ".au-dock.at-br{right:12px;bottom:12px}.au-dock.at-bl{left:12px;bottom:12px}.au-dock.at-tr{right:12px;top:12px}.au-dock.at-tl{left:12px;top:12px}.au-dock .au-cbtn{width:36px;height:36px;padding:0;justify-content:center}.au-dock .au-cbtn-comments{width:auto;padding:0 9px}.au-dock .au-cbtn-label{display:none}.au-dock{height:44px}.au-grip{height:36px}" +
        // The bar keeps the title, Comments and the menu; the rest moves in.
        ".au-bar{gap:8px;padding:0 8px 0 10px}.au-bar .au-controls{gap:8px}.au-bar .au-cbtn{height:36px}.au-bar .au-cbtn-comments{min-width:44px;justify-content:center}.au-bar .au-cbtn.is-icon{width:44px}.au-bar .au-cbtn-comments .au-cbtn-label,.au-bar .au-cbtn-share,.au-bar .au-cbtn-agent{display:none}.au-menu-item{min-height:44px}.au-menu-item.is-narrow{display:flex}" +
        // The comments column becomes a sheet over the page.
        ".au-col.is-open{position:fixed;left:0;right:0!important;top:auto;bottom:0;z-index:20;width:auto;height:82dvh;max-height:none;border:0;border-radius:16px 16px 0 0;box-shadow:0 -12px 40px rgba(8,30,32,.25);overflow:hidden;transform:none}.au-col .au-panel{height:100%;max-height:none}.au-col .au-col-back,.au-col-size{display:none!important}}",
      // The bar sheds detail before it sheds controls.
      "@media (max-width:1040px){.au-bar-chip{display:none}}",
      "@media (max-width:860px){.au-bar-meta{display:none}.au-bar .au-cbtn-agent .au-cbtn-label{display:none}.au-bar .au-cbtn-agent{width:30px;padding:0;justify-content:center}}",
      // Respect reduced-motion preferences.
      "@media (prefers-reduced-motion:reduce){.au-mark.au-pulse,.au-skel-line,.au-panel.is-busy .au-loadbar,.au-pin:hover,.au-cbtn:active,.au-item.is-pending.au-enter,.au-reply.is-pending.au-enter,.au-col{animation:none;transition:none}}",
    ].join("");
  }
})();
