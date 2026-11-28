import assert from "node:assert/strict";
import test from "node:test";
import { viewerCookieName } from "../src/auth.ts";
import { fixture } from "./security-review/fixture.ts";

// The email route asks a resolver whether the domain takes mail; answer here.
function withMailDomains<T>(run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ Status: 0, Answer: [{ type: 15 }] }), {
      headers: { "Content-Type": "application/dns-json" },
    })) as typeof fetch;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

// A public artifact is read without a session, but a comment needs a name.
// The widget's "Add email & post" and the 401 from /_au/comments both send
// the visitor to /_au/gate/email, which refused public artifacts from
// 2026-09-25 until this test: nobody outside the workspace could comment.
test("a visitor to a public artifact leaves an email once and comments", () =>
  withMailDomains(async () => {
    const f = fixture();
    const a = f.artifact("art_open", "org_victim", "public");
    const post = (headers: Record<string, string> = {}) =>
      f.request("/_au/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "CF-Connecting-IP": "192.0.2.7",
          ...headers,
        },
        body: JSON.stringify({
          artifact_key: a.url_key,
          body: "The second chart has no legend.",
        }),
      });

    const refused = await post();
    assert.equal(refused.status, 401);
    const told = (await refused.json()) as {
      access: { email_self_serve: string };
    };
    assert.match(told.access.email_self_serve, /\/_au\/gate\/email/);

    // What that hint says to do, and what the widget does.
    const gate = await f.form("/_au/gate/email", {
      artifact_key: a.url_key,
      email: "reader@example.org",
    });
    assert.equal(gate.status, 200);
    const { token } = (await gate.json()) as { token: string };
    assert.ok(token);
    const cookie = (gate.headers.get("Set-Cookie") || "").split(";")[0] || "";
    assert.ok(cookie.startsWith(`${viewerCookieName(a.id)}=`));

    // An agent sends the token; the widget's fetch sends the cookie.
    for (const headers of [
      { Authorization: `Bearer ${token}` },
      { Cookie: cookie },
    ]) {
      const made = await post(headers);
      assert.equal(made.status, 200);
    }
    const rows = f.raw
      .prepare(
        "SELECT email, body FROM comments WHERE artifact_id = ? ORDER BY id",
      )
      .all(a.id) as Array<{ email: string; body: string }>;
    assert.deepEqual(
      rows.map((row) => row.email),
      ["reader@example.org", "reader@example.org"],
    );
    // The address is the visitor's word: recorded as not verified.
    const view = f.raw
      .prepare("SELECT email, verified FROM views WHERE artifact_id = ?")
      .get(a.id) as { email: string; verified: number };
    assert.equal(view.email, "reader@example.org");
    assert.equal(Number(view.verified), 0);
  }));

test("the email route still sends a verified gate to the one-time code", () =>
  withMailDomains(async () => {
    const f = fixture();
    const a = f.artifact("art_checked", "org_victim", "verified_email");
    const gate = await f.form("/_au/gate/email", {
      artifact_key: a.url_key,
      email: "reader@example.org",
    });
    assert.equal(gate.status, 400);
    assert.equal(
      ((await gate.json()) as { error: { code: string } }).error.code,
      "otp_required",
    );
  }));
