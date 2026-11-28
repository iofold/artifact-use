// Republishing by the url_key a publish returned. Every publish result tells
// the agent to do exactly that, so the key has to find the artifact whatever
// shape it has: 32 hex characters today, six characters before 2026-10-24.
import assert from "node:assert/strict";
import test from "node:test";
import { bearer, fixture } from "./security-review/fixture.ts";

type Published = {
  artifact: { id: string; slug: string; url_key: string };
  version: { id: string };
};

function publisher(f: ReturnType<typeof fixture>, token: string) {
  const post = (path: string, body: Record<string, unknown>) =>
    f.request(path, {
      method: "POST",
      headers: { ...bearer(token), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const count = (org: string) =>
    (
      f.raw
        .prepare("SELECT COUNT(*) AS n FROM artifacts WHERE org_id = ?")
        .get(org) as { n: number }
    ).n;
  return { post, count };
}

test("the url_key a publish returns names the same artifact on the next publish", async () => {
  const f = fixture();
  const { post, count } = publisher(f, await f.creator());

  const firstRes = await post("/api/v1/publish/start", {
    artifact: "quarterly-review",
  });
  assert.equal(firstRes.status, 200);
  const first = (await firstRes.json()) as Published;
  assert.match(first.artifact.url_key, /^quarterly-review-[a-f0-9]{32}$/);
  assert.equal(count("org_victim"), 1);
  // Finish that version by hand: the fixture has no upload storage.
  f.raw
    .prepare("UPDATE artifact_versions SET status = 'complete' WHERE id = ?")
    .run(first.version.id);
  f.raw
    .prepare("UPDATE artifacts SET current_version_id = ? WHERE id = ?")
    .run(first.version.id, first.artifact.id);

  // What every publish result tells the agent to send next: the url_key and
  // the version it started from.
  for (const path of [
    "/api/v1/publish/start",
    "/api/v1/publish/upload-session",
  ]) {
    const res = await post(path, {
      artifact: first.artifact.url_key,
      base_version_id: first.version.id,
      change_note: "Revised the heading",
    });
    assert.equal(res.status, 200, `${path} is not a version_conflict`);
    const again = (await res.json()) as Published;
    assert.equal(again.artifact.id, first.artifact.id, path);
    assert.equal(again.artifact.slug, "quarterly-review", path);
  }
  assert.equal(count("org_victim"), 1, "no artifact was named after the key");

  // The slug still works, and a stale base is refused against the real
  // current version instead of "no published version yet".
  const bySlug = await post("/api/v1/publish/start", {
    artifact: "quarterly-review",
  });
  assert.equal(
    ((await bySlug.json()) as Published).artifact.id,
    first.artifact.id,
  );
  const stale = await post("/api/v1/publish/start", {
    artifact: first.artifact.url_key,
    base_version_id: "ver_somebody_elses",
  });
  assert.equal(stale.status, 409);
  assert.equal(
    ((await stale.json()) as { error: { current_version_id: string } }).error
      .current_version_id,
    first.version.id,
  );
  assert.equal(count("org_victim"), 1);
});

test("a six-character url_key from before the keys grew still names its artifact", async () => {
  const f = fixture();
  const old = f.artifact("art_legacy");
  assert.match(old.url_key, /-[a-z0-9]{6}$/);
  const { post, count } = publisher(f, await f.creator());
  const res = await post("/api/v1/publish/start", { artifact: old.url_key });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Published).artifact.id, old.id);
  assert.equal(count("org_victim"), 1);
});

test("another workspace's url_key does not reach their artifact", async () => {
  const f = fixture();
  const theirs = f.artifact("art_theirs", "org_victim");
  const { post, count } = publisher(f, await f.creator("org_other"));
  const res = await post("/api/v1/publish/start", { artifact: theirs.url_key });
  assert.equal(res.status, 200);
  const mine = (await res.json()) as Published;
  assert.notEqual(mine.artifact.id, theirs.id);
  assert.equal(
    count("org_other"),
    1,
    "a new artifact in the caller's workspace",
  );
  const untouched = f.raw
    .prepare("SELECT updated_at, org_id FROM artifacts WHERE id = ?")
    .get(theirs.id) as { updated_at: number; org_id: string };
  assert.deepEqual({ ...untouched }, { updated_at: 1, org_id: "org_victim" });
});
