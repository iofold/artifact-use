// Bar or dock. A browser tab opening a bar-mode page gets the shell (a bar and
// a frame); the frame, agents and scripts get the page itself from the same
// URL. A dock-mode artifact is never framed. See src/shell.ts.
//
// A new artifact gets the dock. The fixture's rows are written straight into
// the table and so carry the column's older default, the bar, like every
// artifact published before the default changed.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { issueAdminCsrfToken, viewerCookieName } from "../src/auth.ts";
import { controlsMode } from "../src/shell.ts";
import { nowSec } from "../src/util.ts";
import { seenCookieName } from "../src/views.ts";
import type { Artifact } from "../src/types.ts";
import { bearer, fixture } from "./security-review/fixture.ts";

const CHROME =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const tab = {
  Accept: "text/html",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
};
const framed = {
  Accept: "text/html",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "iframe",
  "Sec-Fetch-Site": "same-origin",
};

function shared() {
  const f = fixture();
  f.env.ARTIFACT_SHARED_ORIGIN = "true";
  return f;
}

function config(html: string): Record<string, unknown> {
  const found = /window\.__AU_FEEDBACK__=(\{.*?\});<\/script>/.exec(html);
  assert.ok(found, "the widget is configured");
  return JSON.parse(found[1]!) as Record<string, unknown>;
}

function dock(f: ReturnType<typeof fixture>, a: Artifact) {
  f.raw
    .prepare("UPDATE artifacts SET controls_mode = 'dock' WHERE id = ?")
    .run(a.id);
}

test("a browser tab gets the shell; the frame under it gets the page", async () => {
  const f = shared();
  const a = f.artifact("art_bar", "org_other", "public");
  const path = `/go/${a.url_key}/?tab=2&q=a%22b`;

  const top = await f.request(path, { headers: tab });
  assert.equal(top.status, 200);
  assert.equal(top.headers.get("X-Artifact-Shell"), a.current_version_id);
  assert.equal(
    top.headers.get("X-Artifact-Version"),
    null,
    "the shell carries none of the artifact's bytes",
  );
  assert.equal(
    top.headers.get("Content-Security-Policy"),
    "frame-ancestors 'none'",
  );
  assert.equal(top.headers.get("X-Frame-Options"), "DENY");
  assert.equal(top.headers.get("Cache-Control"), "private, no-store");
  const shell = await top.text();
  assert.doesNotMatch(shell, /PRIVATE_ARTIFACT_BYTES/);
  // The frame starts on the address in the tab, query string included.
  const frame =
    /<iframe id="au-frame" name="au-artifact"[^>]* src="([^"]*)"/.exec(shell);
  assert.ok(frame, "the shell frames the page");
  assert.equal(
    frame[1]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"'),
    `/go/${a.url_key}/?tab=2&q=a%22b`,
  );
  const host = config(shell);
  assert.equal(host.mode, "host");
  assert.equal(host.title, "Synthetic art_bar");
  assert.equal(host.basePath, `/go/${a.url_key}/`);
  assert.equal(typeof host.publishedAt, "number");

  const inner = await f.request(path, { headers: framed });
  assert.equal(inner.status, 200);
  assert.equal(inner.headers.get("X-Artifact-Version"), a.current_version_id);
  assert.equal(inner.headers.get("X-Artifact-Shell"), null);
  assert.equal(inner.headers.get("Content-Security-Policy"), null);
  assert.equal(inner.headers.get("X-Frame-Options"), null);
  const page = await inner.text();
  assert.match(page, /PRIVATE_ARTIFACT_BYTES/);
  const pageConfig = config(page);
  assert.equal(pageConfig.mode, undefined, "the page decides its own part");
  assert.equal(pageConfig.basePath, `/go/${a.url_key}/`);
});

test("agents, curl and fetch() get the page, never the shell", async () => {
  const f = shared();
  const a = f.artifact("art_agents", "org_other", "public");
  const requests: Record<string, string>[] = [
    { Accept: "text/html" },
    {},
    {
      Accept: "text/html",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    },
    { ...tab, Authorization: "Bearer not-a-real-token" },
  ];
  for (const headers of requests) {
    const response = await f.request(`/go/${a.url_key}/`, { headers });
    assert.equal(response.headers.get("X-Artifact-Shell"), null);
    assert.match(await response.text(), /PRIVATE_ARTIFACT_BYTES/);
  }
  // Other files are themselves in a tab too.
  const file = await f.request(`/go/${a.url_key}/private.txt`, {
    headers: tab,
  });
  assert.equal(file.headers.get("X-Artifact-Shell"), null);
  assert.equal(await file.text(), "PRIVATE_FILE_BYTES");
  // HEAD describes the page.
  const head = await f.request(`/go/${a.url_key}/`, {
    method: "HEAD",
    headers: tab,
  });
  assert.equal(head.headers.get("X-Artifact-Shell"), null);
  assert.equal(head.headers.get("X-Artifact-Version"), a.current_version_id);
});

test("an artifact set to dock is never framed", async () => {
  const f = shared();
  const a = f.artifact("art_dock", "org_other", "public");
  assert.equal(controlsMode(a), "bar", "a row from before the dock default");
  dock(f, a);
  const top = await f.request(`/go/${a.url_key}/`, { headers: tab });
  assert.equal(top.headers.get("X-Artifact-Shell"), null);
  assert.equal(top.headers.get("Content-Security-Policy"), null);
  const page = await top.text();
  assert.match(page, /PRIVATE_ARTIFACT_BYTES/);
  assert.doesNotMatch(page, /id="au-frame"/);
  assert.equal(config(page).mode, undefined);
  assert.equal(controlsMode({ controls_mode: "dock" }), "dock");
  assert.equal(controlsMode({ controls_mode: "bar" }), "bar");
  assert.equal(controlsMode({ controls_mode: "anything else" }), "dock");
  assert.equal(controlsMode({}), "dock");
});

test("a new artifact gets the dock; the bar is asked for by name", async () => {
  const f = shared();
  const token = await f.creator();
  const publish = async (body: Record<string, unknown>) => {
    const res = await f.request("/api/v1/publish/html", {
      method: "POST",
      headers: { ...bearer(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        html: "<!doctype html><title>t</title><h1>FRESH_PAGE</h1>",
        gate_level: "public",
        ...body,
      }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `publish answered ${res.status}: ${text}`);
    return (
      JSON.parse(text) as {
        artifact: { url_key: string; controls_mode: string };
      }
    ).artifact;
  };
  const mode = (key: string) =>
    (
      f.raw
        .prepare("SELECT controls_mode FROM artifacts WHERE url_key = ?")
        .get(key) as { controls_mode: string }
    ).controls_mode;

  // Nothing said: the page is the whole tab, with the dock on it.
  const plain = await publish({ artifact: "fresh-report" });
  assert.equal(plain.controls_mode, "dock", "and the publish reply says so");
  assert.equal(mode(plain.url_key), "dock");
  const top = await f.request(`/go/${plain.url_key}/`, { headers: tab });
  assert.equal(top.status, 200);
  assert.equal(top.headers.get("X-Artifact-Shell"), null);
  const page = await top.text();
  assert.match(page, /FRESH_PAGE/);
  assert.doesNotMatch(page, /id="au-frame"/);
  assert.equal(config(page).mode, undefined, "the widget draws its dock");
  assert.equal(config(page).barHidden, undefined);

  // The bar, for the artifacts that should have it.
  const barred = await publish({ artifact: "fresh-brief", controls: "bar" });
  assert.equal(mode(barred.url_key), "bar");
  const shell = await f.request(`/go/${barred.url_key}/`, { headers: tab });
  assert.equal(shell.headers.get("X-Artifact-Shell") !== null, true);
  assert.match(await shell.text(), /<iframe id="au-frame"/);
  // A republish that does not name it keeps the bar.
  await publish({ artifact: barred.url_key });
  assert.equal(mode(barred.url_key), "bar");

  // An artifact from before the default keeps the bar it was published with,
  // through a republish too.
  const old = f.artifact("art_older", "org_victim", "public");
  assert.equal(mode(old.url_key), "bar");
  await publish({ artifact: old.url_key });
  assert.equal(mode(old.url_key), "bar");
});

test("no shell where the page under it could not run", async () => {
  // Neither per-artifact hosts nor the shared origin: artifact HTML is served
  // inert and unframeable on the site origin, exactly as before.
  const f = fixture();
  const a = f.artifact("art_inert2", "org_other", "public");
  const top = await f.request(`/go/${a.url_key}/`, { headers: tab });
  assert.equal(top.headers.get("X-Artifact-Shell"), null);
  assert.match(top.headers.get("Content-Security-Policy") || "", /sandbox/);
  assert.match(await top.text(), /PRIVATE_ARTIFACT_BYTES/);
});

test("on a per-artifact host the shell and the page share that host", async () => {
  const f = fixture();
  f.env.ARTIFACT_HOST_SUFFIX = "pages.example";
  const a = f.artifact("art_hosted", "org_other", "public");
  const url = `https://a-hosted.pages.example/go/${a.url_key}/`;
  const { default: worker } = await import("../src/index.ts");
  const top = await worker.fetch(new Request(url, { headers: tab }), f.env);
  assert.equal(top.status, 200);
  assert.equal(top.headers.get("X-Artifact-Shell"), a.current_version_id);
  assert.match(await top.text(), /<iframe id="au-frame"/);
  const inner = await worker.fetch(
    new Request(url, { headers: framed }),
    f.env,
  );
  assert.equal(inner.headers.get("X-Artifact-Shell"), null);
  assert.equal(inner.headers.get("Content-Security-Policy"), null);
  assert.match(await inner.text(), /PRIVATE_ARTIFACT_BYTES/);
  // The stable link on the site origin still hands the tab to that host.
  const stable = await f.request(`/go/${a.url_key}/`, {
    redirect: "manual",
    headers: tab,
  });
  assert.equal(stable.status, 302);
  assert.equal(
    new URL(stable.headers.get("Location") || "").host,
    "a-hosted.pages.example",
  );
});

test("the shell is behind the gate like the page it frames", async () => {
  const f = shared();
  const a = f.artifact("art_gated", "org_victim", "email");
  const top = await f.request(`/go/${a.url_key}/`, { headers: tab });
  const gate = await top.text();
  assert.equal(top.headers.get("X-Artifact-Shell"), null);
  assert.doesNotMatch(gate, /id="au-frame"/);
  // The gate says what it guards, so a shared link is recognisable; the page
  // stays behind it.
  assert.match(gate, /<h1>Synthetic art_gated<\/h1>/);
  assert.doesNotMatch(gate, /PRIVATE_ARTIFACT_BYTES|PRIVATE_FILE_BYTES/);
  // With a session, the same tab gets the shell.
  const cookie = `${viewerCookieName(a.id)}=${encodeURIComponent(await f.viewer(a, { verified: false }))}`;
  const open = await f.request(`/go/${a.url_key}/`, {
    headers: { ...tab, Cookie: cookie },
  });
  assert.equal(open.headers.get("X-Artifact-Shell"), a.current_version_id);
  assert.equal(config(await open.text()).title, "Synthetic art_gated");
});

test("a frame that hits the gate is sent to it, not shown it", async () => {
  const f = shared();
  const a = f.artifact("art_lapsed", "org_victim", "email");
  // Under our own bar: the whole tab goes to the gate.
  const ours = await f.request(`/go/${a.url_key}/page.html`, {
    headers: framed,
  });
  assert.equal(ours.status, 401);
  assert.equal(ours.headers.get("X-Frame-Options"), null, "it must render");
  assert.equal(ours.headers.get("Content-Security-Policy"), null);
  const body = await ours.text();
  assert.match(body, /window\.top\.location\.replace\(location\.href\)/);
  assert.match(body, /target="_top"/);
  assert.doesNotMatch(body, /Synthetic art_lapsed|PRIVATE_ARTIFACT_BYTES/);
  // Embedded by somebody else: offer the page in a tab of its own, and never
  // move their page.
  const theirs = await f.request(`/go/${a.url_key}/`, {
    headers: { ...framed, "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(theirs.status, 401);
  const embed = await theirs.text();
  assert.match(embed, /target="_blank"/);
  assert.doesNotMatch(embed, /window\.top/);
  // A tab still gets the gate itself, which refuses to be framed.
  const top = await f.request(`/go/${a.url_key}/`, { headers: tab });
  assert.equal(top.headers.get("X-Frame-Options"), "DENY");
  // Agents keep their machine-readable answer.
  const agent = await f.request(`/go/${a.url_key}/`, {
    headers: { Accept: "application/json" },
  });
  assert.equal(agent.status, 401);
  assert.equal(
    ((await agent.json()) as { error: { code: string } }).error.code,
    "gate_required",
  );
});

test("a title cannot break out of the shell", async () => {
  const f = shared();
  const a = f.artifact("art_title", "org_other", "public");
  const LINE_SEPARATOR = String.fromCharCode(0x2028);
  const title = `</script><script>alert(1)</script><img src=x onerror=alert(2)>"'&${LINE_SEPARATOR}`;
  f.raw.prepare("UPDATE artifacts SET title = ? WHERE id = ?").run(title, a.id);
  const shell = await (
    await f.request(`/go/${a.url_key}/`, { headers: tab })
  ).text();
  assert.doesNotMatch(shell, /<script>alert\(1\)/);
  assert.doesNotMatch(shell, /<img src=x/);
  // (Harmless in markup; inside a script it used to end the line.)
  const inline = /window\.__AU_FEEDBACK__=(.*?);<\/script>/.exec(shell);
  assert.equal(inline![1]!.includes(LINE_SEPARATOR), false);
  assert.equal(config(shell).title, title, "and still arrives intact");
  assert.equal(
    (shell.match(/<script>/g) || []).length,
    3,
    "the fragment line, the config and the widget",
  );
});

test("only a member's own tab is told where Share and Admin are", async () => {
  const f = shared();
  const a = f.artifact("art_member", "org_victim", "public");
  const pub = `__Host-au_pub=${encodeURIComponent(await f.publisher())}`;
  const member = config(
    await (
      await f.request(`/go/${a.url_key}/`, {
        headers: { ...tab, Cookie: pub },
      })
    ).text(),
  );
  assert.equal(member.shareUrl, `/admin/share?artifact=${a.id}`);
  assert.equal(member.adminUrl, `/admin?open=${a.id}`);
  // The page inside the frame shares a realm with the artifact: it gets none.
  const inner = config(
    await (
      await f.request(`/go/${a.url_key}/`, {
        headers: { ...framed, Cookie: pub },
      })
    ).text(),
  );
  assert.equal("shareUrl" in inner, false);
  assert.equal("adminUrl" in inner, false);
  const viewer = config(
    await (await f.request(`/go/${a.url_key}/`, { headers: tab })).text(),
  );
  assert.equal("shareUrl" in viewer, false);
  assert.equal("adminUrl" in viewer, false);
});

test("which version this is, is said between the bar and the page, not on the page", async () => {
  const f = shared();
  const a = f.artifact("art_old", "org_victim", "public");
  f.raw
    .prepare(
      `INSERT INTO artifact_versions (id, artifact_id, org_id, status, entrypoint, created_by, created_at)
       VALUES ('ver_first', ?, ?, 'complete', 'index.html', 'user_AUDIT', 100)`,
    )
    .run(a.id, a.org_id);
  await f.env.BUCKET.put(
    "art_old/first.html",
    new TextEncoder().encode(
      "<!doctype html><title>First</title><body><header>FIRST_PAGE</header>",
    ),
    { httpMetadata: { contentType: "text/html" } },
  );
  f.raw
    .prepare(
      `INSERT INTO artifact_files (version_id, path, storage_key, content_type, size, uploaded_at)
       VALUES ('ver_first', 'index.html', 'art_old/first.html', 'text/html', 60, 1)`,
    )
    .run();
  const pub = `__Host-au_pub=${encodeURIComponent(await f.publisher())}`;
  const old = `/go/${a.url_key}/_v/ver_first/`;

  // The tab: the shell for that version, with the notice under the bar.
  const shell = await f.request(old, { headers: { ...tab, Cookie: pub } });
  assert.equal(shell.headers.get("X-Artifact-Shell"), "ver_first");
  const shellHtml = await shell.text();
  assert.ok(
    shellHtml.includes(
      '<div id="au-bar"></div><div id="au-note" role="status" data-au-version="ver_first">' +
        '<span>Not the current version · from <time datetime="1970-01-01T00:01:40.000Z">1970-01-01 00:01 UTC</time></span>' +
        `<a href="/go/${a.url_key}/">Open current</a></div><div id="au-stage">`,
    ),
    "the notice is the shell's, between the bar and the stage",
  );
  // It takes room of its own and steps aside for printing.
  assert.match(shellHtml, /#au-note\{flex:0 0 auto;/);
  assert.match(
    shellHtml,
    /@media print\{[^@]*#au-note[^@]*display:none!important/,
  );

  // The frame under it: the old page with nothing laid over its top.
  const page = await (
    await f.request(old, { headers: { ...framed, Cookie: pub } })
  ).text();
  assert.match(page, /FIRST_PAGE/);
  assert.doesNotMatch(page, /au-version-banner|au-note/);
  assert.equal(config(page).versionId, "ver_first");

  // The stable link has nothing to say about versions.
  const stable = await (
    await f.request(`/go/${a.url_key}/`, { headers: { ...tab, Cookie: pub } })
  ).text();
  assert.doesNotMatch(stable, /id="au-note"/);

  // A frame on somebody else's page has no bar of ours around it.
  const elsewhere = await (
    await f.request(old, {
      headers: { ...framed, "Sec-Fetch-Site": "cross-site", Cookie: pub },
    })
  ).text();
  assert.match(
    elsewhere,
    /<div id="au-version-banner" data-au-version="ver_first"/,
  );

  // As the whole tab (dock) the page has to carry the strip itself.
  dock(f, a);
  const whole = await (
    await f.request(old, { headers: { ...tab, Cookie: pub } })
  ).text();
  assert.match(whole, /FIRST_PAGE/);
  assert.match(
    whole,
    /<div id="au-version-banner" data-au-version="ver_first"/,
  );
  assert.match(whole, /target="_top"[^>]*>Open current<\/a>/);
});

test("a page that refuses frames can ask to be left unframed", async () => {
  const f = shared();
  const a = f.artifact("art_bare", "org_other", "public");
  const top = await f.request(`/go/${a.url_key}/`, {
    headers: { ...tab, Cookie: "au_bare=1" },
  });
  assert.equal(top.headers.get("X-Artifact-Shell"), null);
  assert.match(await top.text(), /PRIVATE_ARTIFACT_BYTES/);
  const source = await readFile("apps/worker/src/widget/feedback.js", "utf8");
  // The shell sets it for this artifact's path only, and only after a loop.
  // (Found on staging, 2026-11-27.)
  assert.match(
    source,
    /"au_bare=1; Path=" \+\s+basePath \+\s+"; Max-Age=1800; Secure; SameSite=Lax"/,
  );
  // Three untouched bounces in a row, however slow each one is: a count of
  // loads per second missed the loop over a real network.
  assert.match(source, /if \(bounces >= 3 && basePath\)/);
  assert.match(source, /CFG\.scripted === true &&/);
  assert.match(source, /!last\.touched &&/);
  assert.match(source, /touched: sentOn \|\| !!\(ua && ua\.hasBeenActive\)/);
  // Only a script on this origin sending the tab here counts as a bounce:
  // the address bar, a reopened link and a person's click do not.
  const scripted = async (headers: Record<string, string>) =>
    config(
      await (
        await f.request(`/go/${a.url_key}/`, {
          headers: { ...tab, ...headers },
        })
      ).text(),
    ).scripted;
  assert.equal(await scripted({ "Sec-Fetch-Site": "same-origin" }), true);
  assert.equal(
    await scripted({ "Sec-Fetch-Site": "same-origin", "Sec-Fetch-User": "?1" }),
    undefined,
  );
  assert.equal(await scripted({ "Sec-Fetch-Site": "none" }), undefined);
  assert.equal(await scripted({ "Sec-Fetch-Site": "cross-site" }), undefined);
  assert.equal(await scripted({}), undefined);
  assert.doesNotMatch(source, /loads\.length/);
});

test("a public view is counted once for the tab and its frame", async () => {
  const f = shared();
  const a = f.artifact("art_views", "org_other", "public");
  const count = () =>
    (
      f.raw
        .prepare("SELECT COUNT(*) AS n FROM views WHERE artifact_id = ?")
        .get(a.id) as { n: number }
    ).n;
  const top = await f.request(`/go/${a.url_key}/`, {
    headers: { ...tab, "User-Agent": CHROME, "CF-Connecting-IP": "192.0.2.7" },
  });
  assert.equal(count(), 1, "the shell is the view");
  const seen = top.headers
    .getSetCookie()
    .find((c) => c.startsWith(seenCookieName(a.id)));
  assert.ok(seen, "and marks the browser as seen");
  await f.request(`/go/${a.url_key}/`, {
    headers: {
      ...framed,
      "User-Agent": CHROME,
      "CF-Connecting-IP": "192.0.2.7",
      Cookie: seen.split(";")[0]!,
    },
  });
  assert.equal(count(), 1, "the frame is the same visit");
});

test("a missing page inside the frame shows an error it can render", async () => {
  const f = shared();
  const a = f.artifact("art_missing", "org_other", "public");
  const inner = await f.request(`/go/${a.url_key}/nope.html`, {
    headers: framed,
  });
  assert.equal(inner.status, 404);
  assert.equal(inner.headers.get("X-Frame-Options"), "SAMEORIGIN");
  assert.equal(
    inner.headers.get("Content-Security-Policy"),
    "frame-ancestors 'self'",
  );
  assert.match(await inner.text(), /<base target="_top">/);
  // In a tab it is an ordinary error page: no shell, no framing.
  const top = await f.request(`/go/${a.url_key}/nope.html`, { headers: tab });
  assert.equal(top.status, 404);
  assert.equal(top.headers.get("X-Artifact-Shell"), null);
  assert.equal(top.headers.get("X-Frame-Options"), "DENY");
});

test("controls are set on PATCH, at publish time and from the admin", async () => {
  const f = shared();
  const a = f.artifact("art_setting", "org_victim", "public");
  const token = await f.creator();
  const mode = () =>
    (
      f.raw
        .prepare("SELECT controls_mode FROM artifacts WHERE id = ?")
        .get(a.id) as { controls_mode: string }
    ).controls_mode;
  const patch = (body: unknown) =>
    f.request(`/api/v1/artifacts/${a.url_key}`, {
      method: "PATCH",
      headers: { ...bearer(token), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal(
    mode(),
    "bar",
    "the column's default, for rows written directly",
  );

  const toDock = await patch({ controls: "dock" });
  assert.equal(toDock.status, 200);
  assert.equal(mode(), "dock");
  const stays = await patch({ feedback: "shared" });
  assert.equal(stays.status, 200);
  assert.equal(mode(), "dock", "left alone when not named");
  const bad = await patch({ controls: "sidebar" });
  assert.equal(bad.status, 400);
  assert.equal(
    ((await bad.json()) as { error: { code: string } }).error.code,
    "invalid_controls",
  );
  assert.equal((await patch({ controls: "bar" })).status, 200);
  assert.equal(mode(), "bar");

  // Publishing names it once; a republish without it keeps the choice.
  const published = () =>
    (
      f.raw
        .prepare("SELECT controls_mode FROM artifacts WHERE slug = ?")
        .get("full-screen-app") as { controls_mode: string }
    ).controls_mode;
  const start = (body: Record<string, unknown>) =>
    f.request("/api/v1/publish/start", {
      method: "POST",
      headers: { ...bearer(token), "Content-Type": "application/json" },
      body: JSON.stringify({ artifact: "full-screen-app", ...body }),
    });
  assert.equal((await start({ controls: "dock" })).status, 200);
  assert.equal(published(), "dock");
  assert.equal((await start({})).status, 200);
  assert.equal(published(), "dock");
  const refused = await start({ controls: "window" });
  assert.equal(refused.ok, false);
  assert.equal(published(), "dock");

  // The admin sheet's select.
  const raw = await f.publisher();
  const csrf = await issueAdminCsrfToken(raw, nowSec() + 3600, f.env);
  const form = (controls: string) =>
    f.request("/admin/artifact/controls", {
      method: "POST",
      redirect: "manual",
      headers: {
        Cookie: `__Host-au_pub=${encodeURIComponent(raw)}; __Host-au_admin_csrf=${encodeURIComponent(csrf.token)}`,
        "X-CSRF-Token": csrf.token,
      },
      body: new URLSearchParams({ artifact_key: a.url_key, controls }),
    });
  const saved = await form("bar");
  assert.ok(saved.status < 400, `admin form answered ${saved.status}`);
  assert.equal(mode(), "bar");
  assert.equal((await form("popup")).status, 400);
  assert.equal(mode(), "bar");
});

test("the two halves of the widget check who they are talking to", async () => {
  const source = await readFile("apps/worker/src/widget/feedback.js", "utf8");
  // Inside the frame: only the parent, only from the shell's origin, only
  // about this artifact, and nothing is acted on before the shell answers.
  assert.match(
    source,
    /if \(e\.source !== window\.parent \|\| e\.origin !== shellOrigin\) return;/,
  );
  assert.match(source, /else if \(welcomed\) pageCommand\(m\.type, m\);/);
  assert.match(source, /window\.parent\.postMessage\(m, shellOrigin\);/);
  // In the shell: only its own frame, only from the frame's origin.
  assert.match(
    source,
    /e\.source !== frame\.contentWindow \|\| e\.origin !== frameOrigin/,
  );
  assert.match(source, /frame\.contentWindow\.postMessage\(m, frameOrigin\);/);
  assert.doesNotMatch(source, /postMessage\([^)]*,\s*"\*"\)/);
  // The page says which version it is, and a bar drawn for another version
  // starts the tab over instead of describing the wrong one.
  assert.match(source, /version: versionId,\n    \};\n  \}/);
  assert.match(
    source,
    /m\.version !== versionId &&\s+startOver\(there\)\s+\)\s+return;/,
  );
  // Those restarts are the bar's own doing: they must not add up to "this
  // page refuses to be framed".
  assert.match(source, /sentOn = true;\n    location\.replace\(url\);/);
  // The address the frame reports must stay inside this artifact.
  assert.match(
    source,
    /if \(!basePath \|\| path\.indexOf\(basePath\) !== 0\) return false;/,
  );
  // Keep the frame's name in step with the server.
  const shell = await readFile("apps/worker/src/shell.ts", "utf8");
  assert.match(shell, /export const FRAME_NAME = "au-artifact";/);
  assert.match(source, /var FRAME_NAME = "au-artifact";/);
  // One object on the page, not three.
  assert.doesNotMatch(source, /au-cta|au-launch|Get your agent to read this/);
});

test("the dock notices a small page control anywhere under it", async () => {
  // The collision check is lifted out of the widget and run against a fake
  // page: a 1440x900 window with a vertical scrollbar and one fixed round
  // button. A member's dock is about 465px wide, and the check once probed
  // only three columns of it, measured from the window's outer width, so a
  // 54px button under the dock went unseen (found on staging, signed in).
  const source = await readFile("apps/worker/src/widget/feedback.js", "utf8");
  const probes = /\n  function probes\(start, len\) \{[\s\S]*?\n  \}\n/.exec(
    source,
  );
  const busy = /\n  function cornerBusy\(at\) \{[\s\S]*?\n  \}\n/.exec(source);
  assert.ok(probes && busy, "probes and cornerBusy are in the widget");

  type Rect = { left: number; top: number; width: number; height: number };
  const VIEW = { w: 1425, h: 900 }; // without the 15px scrollbar
  const DOCK = { width: 465, height: 40, margin: 18 };
  function cornerBusy(button: Rect, at = "br"): boolean {
    const node = {
      getBoundingClientRect: () => button,
      matches: () => false,
    };
    const inside = (x: number, y: number) =>
      x >= button.left &&
      x <= button.left + button.width &&
      y >= button.top &&
      y <= button.top + button.height;
    const left = VIEW.w - DOCK.margin - DOCK.width;
    return new Function(
      "document",
      "dock",
      "innerWidth",
      "innerHeight",
      "getComputedStyle",
      "insideWidget",
      "pageScrolls",
      "INTERACTIVE",
      `${probes![0]}${busy![0]}return cornerBusy;`,
    )(
      {
        documentElement: { clientWidth: VIEW.w, clientHeight: VIEW.h },
        body: {},
        elementsFromPoint: (x: number, y: number) =>
          inside(x, y) ? [node] : [],
      },
      {
        getBoundingClientRect: () => ({
          left,
          right: left + DOCK.width,
          width: DOCK.width,
          height: DOCK.height,
        }),
      },
      1440,
      900,
      () => ({ position: "fixed" }),
      () => false,
      () => true,
      "button",
    )(at);
  }

  const dockLeft = VIEW.w - DOCK.margin - DOCK.width;
  const dockTop = VIEW.h - DOCK.margin - DOCK.height;
  // Slide a 54px button along the dock's footprint: seen at every position.
  for (let x = dockLeft - 50; x <= dockLeft + DOCK.width - 4; x += 3)
    assert.equal(
      cornerBusy({ left: x, top: dockTop - 16, width: 54, height: 54 }),
      true,
      `a button at x=${x}`,
    );
  // The staging case exactly: 54px, 20px from the right and bottom edges.
  assert.equal(
    cornerBusy({ left: 1351, top: 826, width: 54, height: 54 }),
    true,
  );
  // Clear of the dock: beside it, above it, and in another corner.
  for (const clear of [
    { left: dockLeft - 80, top: dockTop, width: 54, height: 54 },
    { left: 1351, top: dockTop - 80, width: 54, height: 54 },
    { left: 20, top: 826, width: 54, height: 54 },
  ])
    assert.equal(cornerBusy(clear), false, JSON.stringify(clear));
  // And the other bottom corner sees its own button.
  assert.equal(
    cornerBusy({ left: 20, top: 826, width: 54, height: 54 }, "bl"),
    true,
  );
});

test("comments float over the page instead of narrowing it", async () => {
  const source = await readFile("apps/worker/src/widget/feedback.js", "utf8");
  // The panel is laid over the stage: the frame beside it is never resized.
  assert.match(source, /\.au-col\{display:none;position:absolute;/);
  assert.doesNotMatch(source, /\.au-col\{[^}]*flex:0 0 min\(420px/);
  // On a phone it is the sheet, whatever side or state the desktop left it in.
  assert.match(
    source,
    /\.au-col\.is-open\{position:fixed;left:0;right:0!important;[^}]*transform:none\}/,
  );
  // It is as tall as its contents up to a default, not the height of the
  // window; the reader's own height and the compact hand-off are opt-in states.
  assert.match(
    source,
    /\.au-col\{[^}]*max-height:min\(560px,calc\(100% - 16px\)\)/,
  );
  assert.doesNotMatch(source, /\.au-col\{[^}]*bottom:8px/);
  assert.match(source, /\.au-col\.is-sized\{height:var\(--au-col-h\)/);
  // The hand-off card's rules are built once and used for both boxes.
  assert.match(source, /agentCardCss\("\.au-col"\)/);
  assert.match(source, /"list",/);
  assert.match(source, /"\{display:none!important\}"/);
  assert.match(source, /\.au-col-back,\.au-col-size\{display:none!important\}/);
  // It steps aside for what the reader asked to see, and only then.
  assert.match(source, /else if \(type === "located"\) onLocated\(d\);/);
  assert.match(
    source,
    /if \(reanchorFor\) \{\s+asideForPick = true;\s+setAside\(true\);/,
  );
  const shell = await readFile("apps/worker/src/shell.ts", "utf8");
  assert.match(shell, /#au-stage\{[^}]*position:relative/);
});

test("the dock's panel opens beside the dock and is only as tall as its contents", async () => {
  const source = await readFile("apps/worker/src/widget/feedback.js", "utf8");
  // Not a fixed share of the window any more: its contents, up to the same
  // default as under the bar, and the reader's own height when they set one.
  assert.match(source, /panel\.classList\.add\("au-pop"\)/);
  assert.match(
    source,
    /\.au-panel\.au-pop\{height:auto;max-height:min\(560px,calc\(100dvh - 88px\)\)\}/,
  );
  assert.match(source, /\.au-pop\.is-sized\{height:var\(--au-col-h\)/);
  assert.match(source, /agentCardCss\("\.au-pop"\)/);
  // In the dock's corner, clear of the dock: above it at the bottom of the
  // window (growing upward, handle on top), below it at the top.
  assert.match(source, /\.au-pop\.by-br\{top:auto;bottom:70px;right:18px/);
  assert.match(source, /\.au-pop\.by-tl\{top:70px;left:18px/);
  assert.match(
    source,
    /\.au-pop\.by-br \.au-col-size,\.au-pop\.by-bl \.au-col-size\{order:-1/,
  );
  // Where the reader dragged it wins over the corner.
  assert.match(
    source,
    /panel\.classList\.toggle\("by-" \+ at, !panel\.style\.left && at === dockAt\)/,
  );
  // The phone sheet is untouched: these rules are for wider windows only.
  assert.match(source, /@media \(min-width:641px\)\{\.au-panel\.au-pop\{/);
});

test("a reader can hide the bar, and gets a way to bring it back", async () => {
  const f = shared();
  const a = f.artifact("art_hide", "org_other", "public");
  const open = async (cookie?: string) => {
    const res = await f.request(`/go/${a.url_key}/`, {
      headers: { ...tab, ...(cookie ? { Cookie: cookie } : {}) },
    });
    return {
      shell: res.headers.get("X-Artifact-Shell"),
      html: await res.text(),
    };
  };

  // By default the tab gets the shell.
  const withBar = await open();
  assert.equal(withBar.shell, a.current_version_id);
  assert.equal(config(withBar.html).barHidden, undefined);

  // The reader's choice: the page alone, told that a bar is being hidden, so
  // its dock can offer "Show the bar".
  const hidden = await open("au_bare=reader");
  assert.equal(hidden.shell, null);
  assert.match(hidden.html, /PRIVATE_ARTIFACT_BYTES/);
  assert.equal(config(hidden.html).barHidden, true);

  // A page that refused frames is not offered a bar it cannot have.
  assert.equal(config((await open("au_bare=1")).html).barHidden, undefined);

  // An artifact set to the dock has no bar to hide or show.
  const d = f.artifact("art_docked", "org_other", "public");
  f.raw
    .prepare("UPDATE artifacts SET controls_mode = 'dock' WHERE id = ?")
    .run(d.id);
  const docked = await f.request(`/go/${d.url_key}/`, {
    headers: { ...tab, Cookie: "au_bare=reader" },
  });
  assert.equal(config(await docked.text()).barHidden, undefined);

  const source = await readFile("apps/worker/src/widget/feedback.js", "utf8");
  // The cookie is the reader's, for this artifact's path, for a year; showing
  // the bar again removes it.
  assert.match(
    source,
    /"au_bare=" \+\s+\(hide \? "reader" : ""\) \+\s+"; Path=" \+\s+basePath/,
  );
  assert.match(source, /\(hide \? 31536000 : 0\)/);
  assert.match(source, /menuItem\("Hide the bar"/);
  assert.match(
    source,
    /if \(MODE !== "host" && barHidden\)\s+menu\.appendChild\(\s+menuItem\("Show the bar"/,
  );
});

test("readers are told they can publish their own; the publishers are not", async () => {
  const f = shared();
  const a = f.artifact("art_cta", "org_other", "public");
  const res = await f.request(`/go/${a.url_key}/`, { headers: tab });
  // The link goes to the site's front page, wherever the artifact is served.
  assert.equal(config(await res.text()).siteUrl, "https://audit.example");

  const source = await readFile("apps/worker/src/widget/feedback.js", "utf8");
  assert.match(
    source,
    /data-own target="_blank" rel="noopener noreferrer" hidden>Publish your own artifact</,
  );
  // Shown only with a site address and only to someone who is not a member
  // (members are the ones given a Share link).
  assert.match(
    source,
    /if \(siteUrl && !shareUrl\) \{\s+ownLink\.href = siteUrl;\s+ownLink\.hidden = false;/,
  );
  assert.match(source, /menuLink\("Publish your own artifact", siteUrl\)/);
  // Only an https address is ever made into a link.
  assert.match(source, /var siteUrl = \/\^https:/);
});
