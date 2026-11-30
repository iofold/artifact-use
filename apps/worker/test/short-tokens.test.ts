import assert from "node:assert/strict";
import test from "node:test";
import { mintCreatorToken, signCreatorToken } from "../src/auth.ts";
import { agentSetupPrompt } from "../src/llms.ts";
import { deleteExpiredDelegatedTokens } from "../src/maintenance.ts";
import { scanForSecrets } from "../src/scan.ts";
import { nowSec, sha256Hex } from "../src/util.ts";
import { bearer, fixture } from "./security-review/fixture.ts";

// A creator token used to be a signed copy of its registry row, about 520
// characters, and half of every setup prompt. It is now a short random string
// whose hash finds the row.

function mint(f: ReturnType<typeof fixture>, days = 90) {
  return mintCreatorToken(f.env, {
    sub: "user_AUDIT",
    orgId: "org_victim",
    email: "victim@example.com",
    label: "Laptop agent",
    source: "admin",
    expiresDays: days,
  });
}

const list = (f: ReturnType<typeof fixture>, token: string) =>
  f.request("/api/v1/artifacts", { headers: bearer(token) });

test("a creator token is 35 characters and only its hash is stored", async () => {
  const f = fixture();
  const { token, id } = await mint(f);
  assert.match(token, /^au_[0-9A-Za-z]{32}$/);
  assert.equal(token.length, 35);

  const row = f.raw
    .prepare("SELECT * FROM creator_tokens WHERE id = ?")
    .get(id) as Record<string, unknown>;
  assert.equal(row.token_hash, await sha256Hex(token));
  assert.equal(row.email, "victim@example.com");
  assert.ok(
    !Object.values(row).includes(token),
    "the token itself is not in its row",
  );

  f.artifact("art_mine", "org_victim", "email");
  const res = await list(f, token);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { artifacts: { id: string }[] };
  assert.deepEqual(
    body.artifacts.map((a) => a.id),
    ["art_mine"],
  );
});

test("a short token is refused once revoked, expired or made up", async () => {
  const f = fixture();
  const { token, id } = await mint(f);
  assert.equal((await list(f, token)).status, 200);

  f.raw
    .prepare("UPDATE creator_tokens SET revoked_at = ? WHERE id = ?")
    .run(nowSec(), id);
  const revoked = await list(f, token);
  assert.equal(revoked.status, 401);
  assert.equal(
    ((await revoked.json()) as { error: { code: string } }).error.code,
    "token_revoked",
  );

  const other = await mint(f);
  f.raw
    .prepare("UPDATE creator_tokens SET expires_at = ? WHERE id = ?")
    .run(nowSec() - 5, other.id);
  const expired = await list(f, other.token);
  assert.equal(expired.status, 401);
  assert.equal(
    ((await expired.json()) as { error: { code: string } }).error.code,
    "token_expired",
  );

  const guessed = await list(f, `au_${"a1".repeat(16)}`);
  assert.equal(guessed.status, 401);
});

test("a token minted before the change still works and can still be revoked", async () => {
  const f = fixture();
  f.raw
    .prepare(
      `INSERT INTO creator_tokens (id, org_id, user_id, label, source, scope, created_at, expires_at)
       VALUES ('crt_old', 'org_victim', 'user_AUDIT', 'Old agent', 'admin', 'org', ?, ?)`,
    )
    .run(nowSec() - 100, nowSec() + 3600);
  const old = await signCreatorToken(
    {
      typ: "creator",
      jti: "crt_old",
      sub: "user_AUDIT",
      org_id: "org_victim",
      scope: "org",
      email: "victim@example.com",
      name: "Old agent",
      permissions: ["artifacts:read"],
      iat: nowSec() - 100,
      exp: nowSec() + 3600,
    },
    f.env,
  );
  assert.ok(old.length > 300, "the old format is the long one");
  assert.equal((await list(f, old)).status, 200);

  f.raw
    .prepare("UPDATE creator_tokens SET revoked_at = ? WHERE id = 'crt_old'")
    .run(nowSec());
  assert.equal((await list(f, old)).status, 401);
});

test("the setup prompt is three lines and carries the token once", async () => {
  const f = fixture("https://artifacts.example.com");
  const { token, expiresAt } = await mint(f);
  const prompt = agentSetupPrompt(f.env, token, expiresAt);
  const lines = prompt.split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[2], token);
  assert.equal(prompt.split(token).length - 1, 1);
  assert.match(lines[0]!, /https:\/\/artifacts\.example\.com\/llms\.txt/);
  assert.match(lines[1]!, /expires \d{4}-\d{2}-\d{2}\)/);
  assert.ok(prompt.length < 320, `prompt is ${prompt.length} characters`);
});

// "Hand to your agent": a viewer's delegated, artifact-scoped token.
async function handOff(f: ReturnType<typeof fixture>, key: string, by: string) {
  const res = await f.request("/_au/agent-token", {
    method: "POST",
    headers: { ...bearer(by), "Content-Type": "application/json" },
    body: JSON.stringify({ artifact_key: key }),
  });
  return {
    status: res.status,
    body: (await res.json()) as {
      token: string;
      prompt: string;
      share_url: string;
      expires_at: number;
      error?: { code: string };
    },
  };
}

test("the hand-off prompt is three lines around a 36-character token", async () => {
  const f = fixture();
  const a = f.artifact("art_gated", "org_victim", "email");
  const { status, body } = await handOff(f, a.url_key, await f.viewer(a));
  assert.equal(status, 200);
  assert.match(body.token, /^auv_[0-9A-Za-z]{32}$/);

  const lines = body.prompt.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /temporary access to "Synthetic art_gated"/);
  assert.match(lines[0]!, /until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  assert.ok(lines[1]!.includes(`/go/${a.url_key}/_au/index.json`));
  assert.equal(
    lines[2],
    `Send this header on every call: Authorization: Bearer ${body.token}`,
  );
  assert.ok(
    body.prompt.length < 520,
    `prompt is ${body.prompt.length} characters`,
  );
  assert.ok(body.share_url.endsWith(`?agent=${body.token}`));

  // The row holds the hash and the session, never the token.
  const rows = f.raw.prepare("SELECT * FROM delegated_tokens").all() as Record<
    string,
    unknown
  >[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.token_hash, await sha256Hex(body.token));
  assert.ok(!JSON.stringify(rows[0]).includes(body.token));
});

test("the hand-off token does what the prompt says, and nothing more", async () => {
  const f = fixture();
  const a = f.artifact("art_gated", "org_victim", "email");
  const other = f.artifact("art_other", "org_victim", "email");
  const { body } = await handOff(f, a.url_key, await f.viewer(a));
  const agent = bearer(body.token);

  // Where the prompt says to start: the files and the comment calls.
  const index = await f.request(`/go/${a.url_key}/_au/index.json`, {
    headers: agent,
  });
  assert.equal(index.status, 200);
  const described = (await index.json()) as {
    base: string;
    feedback: { endpoint: string; list: string };
  };
  assert.ok(described.base.endsWith(`/go/${a.url_key}/`));
  assert.match(described.feedback.endpoint, /\/_au\/comments$/);

  const file = await f.request(`/go/${a.url_key}/private.txt`, {
    headers: agent,
  });
  assert.equal(file.status, 200);
  assert.equal(await file.text(), "PRIVATE_FILE_BYTES");

  const posted = await f.request("/_au/comments", {
    method: "POST",
    headers: { ...agent, "Content-Type": "application/json" },
    body: JSON.stringify({
      artifact_key: a.url_key,
      body: "Checked by agent.",
    }),
  });
  assert.equal(posted.status, 200);

  // By link as well as by header.
  const byLink = await f.request(
    `/go/${a.url_key}/_au/index.json?agent=${body.token}`,
    { headers: { Accept: "application/json" } },
  );
  assert.equal(byLink.status, 200);

  // Not another artifact, and no token of its own.
  const elsewhere = await f.request(`/go/${other.url_key}/_au/index.json`, {
    headers: agent,
  });
  assert.equal(elsewhere.status, 401);
  const again = await handOff(f, a.url_key, body.token);
  assert.equal(again.status, 403);
  assert.equal(again.body.error?.code, "delegation_forbidden");
});

test("an expired hand-off token is refused and its row is swept", async () => {
  const f = fixture();
  const a = f.artifact("art_gated", "org_victim", "email");
  const { body } = await handOff(f, a.url_key, await f.viewer(a));
  f.raw.prepare("UPDATE delegated_tokens SET expires_at = ?").run(nowSec() - 5);
  const res = await f.request(`/go/${a.url_key}/_au/index.json`, {
    headers: bearer(body.token),
  });
  assert.equal(res.status, 401);
  assert.equal(await deleteExpiredDelegatedTokens(f.env), 1);
  assert.equal(
    (
      f.raw.prepare("SELECT COUNT(*) AS n FROM delegated_tokens").get() as {
        n: number;
      }
    ).n,
    0,
  );
});

test("a public artifact's hand-off is two lines and no token", async () => {
  const f = fixture();
  const a = f.artifact("art_open", "org_victim", "public");
  const res = await f.request("/_au/agent-token", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ artifact_key: a.url_key }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { token: null; prompt: string };
  assert.equal(body.token, null);
  assert.equal(body.prompt.split("\n").length, 2);
  assert.ok(body.prompt.includes(`/go/${a.url_key}/_au/index.json`));
});

test("the secret scan catches both short token formats in a publish", () => {
  const creator = `au_${"Ab3dE6gH".repeat(4)}`;
  const delegated = `auv_${"Zx9yW8vU".repeat(4)}`;
  for (const token of [creator, delegated]) {
    const found = scanForSecrets(
      `<p>curl -H "Authorization: Bearer ${token}"</p>`,
      "index.html",
    );
    assert.equal(found.length, 1, token.slice(0, 4));
    assert.equal(found[0]!.kind, "artifact_use_creator_token");
  }
  // An ordinary identifier of the same shape but without a digit is not one.
  assert.deepEqual(
    scanForSecrets(`.au_${"abcdefgh".repeat(4)}{}`, "a.css"),
    [],
  );
});
