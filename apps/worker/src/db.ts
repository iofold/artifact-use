import type {
  Artifact,
  ControlsMode,
  FeedbackMode,
  ArtifactUpstream,
  ArtifactFile,
  ArtifactVersion,
  Creator,
  Env,
  GateLevel,
} from "./types";
import { DEFAULT_CONTROLS_MODE } from "./types";
import type { ShareLink, ShareLinkKind } from "./links";
import type { ViewKind, ViewSource } from "./views";
import {
  artifactUrlCode,
  artifactUrlKey,
  nowSec,
  randomId,
  sha256Hex,
  slugify,
} from "./util";

// Re-home an artifact (with versions, share links, audit trail) into another
// org. newOwner reassigns created_by (super-admin gifting); null preserves
// attribution (self-serve moves between the actor's own workspaces). R2
// objects stay under their original keys — artifact_files.storage_key is
// authoritative. Returns the slug used in the target org (deduped on
// collision); the public url_key never changes.
export async function moveArtifactToOrg(
  env: Env,
  artifact: Artifact,
  targetOrgId: string,
  opts: { newOwner: string | null; actor: string; action: string },
): Promise<string> {
  const slug = await transferSlug(env, artifact, targetOrgId);
  const now = Math.max(nowSec(), Number(artifact.updated_at || 0) + 1);
  const owner = opts.newOwner;
  await env.DB.batch([
    owner
      ? env.DB.prepare(
          "UPDATE artifact_versions SET org_id = ?, created_by = ? WHERE artifact_id = ?",
        ).bind(targetOrgId, owner, artifact.id)
      : env.DB.prepare(
          "UPDATE artifact_versions SET org_id = ? WHERE artifact_id = ?",
        ).bind(targetOrgId, artifact.id),
    ...(owner
      ? [
          env.DB.prepare(
            "UPDATE share_links SET created_by = ? WHERE artifact_id = ?",
          ).bind(owner, artifact.id),
        ]
      : []),
    env.DB.prepare(
      "UPDATE artifacts SET org_id = ?, slug = ?, created_by = COALESCE(?, created_by), updated_at = ? WHERE id = ?",
    ).bind(targetOrgId, slug, owner, now, artifact.id),
    env.DB.prepare(
      `INSERT INTO super_admin_events
       (id, actor_user_id, artifact_id, action, from_org_id, to_org_id, to_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      randomId("evt"),
      opts.actor,
      artifact.id,
      opts.action,
      artifact.org_id,
      targetOrgId,
      owner ?? opts.actor,
      now,
    ),
  ]);
  return slug;
}

async function transferSlug(
  env: Env,
  artifact: Artifact,
  targetOrgId: string,
): Promise<string> {
  const existing = await env.DB.prepare(
    "SELECT id FROM artifacts WHERE org_id = ? AND slug = ? AND id <> ? LIMIT 1",
  )
    .bind(targetOrgId, artifact.slug, artifact.id)
    .first<{ id: string }>();
  if (!existing) return artifact.slug;
  const code = artifactUrlCode(artifact.id);
  for (let i = 0; i < 20; i += 1) {
    const suffix = i ? `-${code}-${i}` : `-${code}`;
    const base = slugify(artifact.slug || "artifact", "artifact")
      .slice(0, Math.max(1, 63 - suffix.length))
      .replace(/-+$/g, "");
    const slug = `${base || "artifact"}${suffix}`;
    const collision = await env.DB.prepare(
      "SELECT id FROM artifacts WHERE org_id = ? AND slug = ? AND id <> ? LIMIT 1",
    )
      .bind(targetOrgId, slug, artifact.id)
      .first<{ id: string }>();
    if (!collision) return slug;
  }
  throw new Error("could not find a unique slug for target org");
}

export async function getArtifactByLegacyPath(
  env: Env,
  legacyPrefix: string,
  slug: string,
): Promise<Artifact | null> {
  return env.DB.prepare(
    `SELECT a.*,
       CASE WHEN os.org_id IS NULL THEN 0 ELSE 1 END AS org_suspended,
       os.reason AS org_moderation_reason
     FROM legacy_artifact_paths p
     JOIN artifacts a ON a.id = p.artifact_id
     LEFT JOIN org_suspensions os ON os.org_id = a.org_id
     WHERE p.legacy_prefix = ? AND p.legacy_slug = ?`,
  )
    .bind(legacyPrefix, slug)
    .first<Artifact>();
}

export async function getArtifactByUrlKey(
  env: Env,
  urlKey: string,
): Promise<Artifact | null> {
  return env.DB.prepare(
    `SELECT a.*,
       CASE WHEN os.org_id IS NULL THEN 0 ELSE 1 END AS org_suspended,
       os.reason AS org_moderation_reason
     FROM artifacts a
     LEFT JOIN org_suspensions os ON os.org_id = a.org_id
     WHERE a.url_key = ?`,
  )
    .bind(urlKey)
    .first<Artifact>();
}

export async function getArtifactById(
  env: Env,
  id: string,
): Promise<Artifact | null> {
  return env.DB.prepare(
    `SELECT a.*,
       CASE WHEN os.org_id IS NULL THEN 0 ELSE 1 END AS org_suspended,
       os.reason AS org_moderation_reason
     FROM artifacts a
     LEFT JOIN org_suspensions os ON os.org_id = a.org_id
     WHERE a.id = ?`,
  )
    .bind(id)
    .first<Artifact>();
}

export async function getArtifactForOrg(
  env: Env,
  orgId: string,
  slug: string,
): Promise<Artifact | null> {
  return env.DB.prepare(
    `SELECT a.*,
       CASE WHEN os.org_id IS NULL THEN 0 ELSE 1 END AS org_suspended,
       os.reason AS org_moderation_reason
     FROM artifacts a
     LEFT JOIN org_suspensions os ON os.org_id = a.org_id
     WHERE a.org_id = ? AND a.slug = ?`,
  )
    .bind(orgId, slug)
    .first<Artifact>();
}

// How a url_key ends: the artifact id's 32 hex characters, or the
// six-character code that keys minted before 2026-10-24 still carry. When the
// keys grew, this check still looked for six, so a republish by url_key
// stopped finding the artifact and made a second one named after the key.
const URL_KEY_TAIL = /-(?:[a-f0-9]{32}|[a-z0-9]{6})$/;

async function artifactByUrlKeyInOrg(
  env: Env,
  orgId: string,
  candidate: string,
): Promise<Artifact | null> {
  if (!URL_KEY_TAIL.test(candidate)) return null;
  const byKey = await getArtifactByUrlKey(env, candidate);
  return byKey && byKey.org_id === orgId ? byKey : null;
}

// The artifact a publish call names, if it exists in the workspace. Agents
// routinely hand back the url_key they were given (slug plus the key's
// tail) as the "artifact" on republish; treating it as a new slug silently
// created duplicates, so both spellings resolve here.
export async function findArtifactForPublish(
  env: Env,
  orgId: string,
  ref: string,
): Promise<Artifact | null> {
  return (
    (await getArtifactForOrg(env, orgId, ref)) ||
    (await artifactByUrlKeyInOrg(env, orgId, ref))
  );
}

export async function upsertArtifact(
  env: Env,
  creator: Creator,
  artifactSlug: string,
  title: string | null,
  description: string | null,
  gateLevel: GateLevel | null,
): Promise<Artifact> {
  const existing = await findArtifactForPublish(
    env,
    creator.orgId,
    artifactSlug,
  );
  const now = Math.max(nowSec(), Number(existing?.updated_at || 0) + 1);
  if (existing) {
    await env.DB.prepare(
      "UPDATE artifacts SET title = ?, description = ?, gate_level = ?, updated_at = ? WHERE id = ?",
    )
      .bind(
        title || existing.title,
        description || existing.description,
        gateLevel || existing.gate_level,
        now,
        existing.id,
      )
      .run();
    return (await getArtifactById(env, existing.id)) as Artifact;
  }
  const id = randomId("art");
  const urlKey = artifactUrlKey(artifactSlug, id);
  await env.DB.prepare(
    `INSERT INTO artifacts
      (id, org_id, slug, url_key, title, description, gate_level, controls_mode, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      creator.orgId,
      artifactSlug,
      urlKey,
      title || artifactSlug,
      description,
      gateLevel || "email",
      // Said here, not left to the column, whose default is the older one.
      DEFAULT_CONTROLS_MODE,
      creator.sub,
      now,
      now,
    )
    .run();
  return (await getArtifactById(env, id)) as Artifact;
}

export async function createDraftVersion(
  env: Env,
  creator: Creator,
  artifact: Artifact,
  entrypoint: string,
  changeNote: string | null = null,
): Promise<ArtifactVersion> {
  const id = randomId("ver");
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO artifact_versions
      (id, artifact_id, org_id, status, entrypoint, created_by, created_at, change_note)
     VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
  )
    .bind(
      id,
      artifact.id,
      creator.orgId,
      entrypoint,
      creator.sub,
      now,
      changeNote,
    )
    .run();
  return (await getVersionForOrg(env, creator.orgId, id)) as ArtifactVersion;
}

export async function getVersionForOrg(
  env: Env,
  orgId: string,
  id: string,
): Promise<ArtifactVersion | null> {
  return env.DB.prepare(
    "SELECT * FROM artifact_versions WHERE id = ? AND org_id = ?",
  )
    .bind(id, orgId)
    .first<ArtifactVersion>();
}

export async function getVersion(
  env: Env,
  id: string,
): Promise<ArtifactVersion | null> {
  return env.DB.prepare("SELECT * FROM artifact_versions WHERE id = ?")
    .bind(id)
    .first<ArtifactVersion>();
}

// A version scoped to its artifact, whatever its status: the caller decides
// whether a draft is acceptable. A foreign id is null, never a hint.
export async function getVersionForArtifact(
  env: Env,
  artifactId: string,
  id: string,
): Promise<ArtifactVersion | null> {
  if (!id) return null;
  return env.DB.prepare(
    "SELECT * FROM artifact_versions WHERE id = ? AND artifact_id = ?",
  )
    .bind(id, artifactId)
    .first<ArtifactVersion>();
}

// Every servable version, newest first. Drafts and aborted uploads are not
// versions from the viewer's point of view and never appear here.
export async function listCompleteVersions(
  env: Env,
  artifactId: string,
): Promise<ArtifactVersion[]> {
  const res = await env.DB.prepare(
    `SELECT * FROM artifact_versions
     WHERE artifact_id = ? AND status = 'complete'
     ORDER BY created_at DESC, id DESC`,
  )
    .bind(artifactId)
    .all<ArtifactVersion>();
  return res.results || [];
}

// Promote (or roll back to) a version: the stable URL serves it from now on.
// updated_at stays monotonic so the preview image URL always changes.
export async function setCurrentVersion(
  env: Env,
  artifact: Artifact,
  versionId: string,
): Promise<Artifact> {
  const now = Math.max(nowSec(), Number(artifact.updated_at || 0) + 1);
  await env.DB.prepare(
    "UPDATE artifacts SET current_version_id = ?, updated_at = ? WHERE id = ?",
  )
    .bind(versionId, now, artifact.id)
    .run();
  return (await getArtifactById(env, artifact.id)) as Artifact;
}

export async function getFile(
  env: Env,
  versionId: string,
  path: string,
): Promise<ArtifactFile | null> {
  return env.DB.prepare(
    "SELECT * FROM artifact_files WHERE version_id = ? AND path = ?",
  )
    .bind(versionId, path)
    .first<ArtifactFile>();
}

export async function listFilesForVersion(
  env: Env,
  versionId: string,
): Promise<ArtifactFile[]> {
  const res = await env.DB.prepare(
    "SELECT * FROM artifact_files WHERE version_id = ? ORDER BY path",
  )
    .bind(versionId)
    .all<ArtifactFile>();
  return res.results || [];
}

export async function upsertFileIfDraft(
  env: Env,
  orgId: string,
  versionId: string,
  path: string,
  storageKey: string,
  contentType: string,
  size: number,
  sha256: string | null,
): Promise<boolean> {
  const now = nowSec();
  const result = await env.DB.prepare(
    `INSERT INTO artifact_files (version_id, path, storage_key, content_type, size, sha256, uploaded_at)
     SELECT ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM artifact_versions WHERE id = ? AND org_id = ? AND status = 'draft')
     ON CONFLICT(version_id, path)
     DO UPDATE SET storage_key = excluded.storage_key, content_type = excluded.content_type,
       size = excluded.size, sha256 = excluded.sha256, uploaded_at = excluded.uploaded_at
     WHERE EXISTS (SELECT 1 FROM artifact_versions WHERE id = ? AND org_id = ? AND status = 'draft')`,
  )
    .bind(
      versionId,
      path,
      storageKey,
      contentType,
      size,
      sha256,
      now,
      versionId,
      orgId,
      versionId,
      orgId,
    )
    .run();
  return result.meta.changes > 0;
}

export async function claimVersionForCompletion(
  env: Env,
  orgId: string,
  versionId: string,
): Promise<boolean> {
  const result = await env.DB.prepare(
    "UPDATE artifact_versions SET status = 'finalizing' WHERE id = ? AND org_id = ? AND status = 'draft'",
  )
    .bind(versionId, orgId)
    .run();
  return result.meta.changes > 0;
}

export async function revertVersionToDraft(
  env: Env,
  orgId: string,
  versionId: string,
): Promise<void> {
  await env.DB.prepare(
    "UPDATE artifact_versions SET status = 'draft' WHERE id = ? AND org_id = ? AND status = 'finalizing'",
  )
    .bind(versionId, orgId)
    .run();
}

export async function completeVersion(
  env: Env,
  version: ArtifactVersion,
  manifestJson: string,
  totalSize: number,
  fileCount: number,
): Promise<void> {
  const now = nowSec();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE artifact_versions SET status = 'complete', manifest_json = ?, total_size = ?, file_count = ?, completed_at = ? WHERE id = ?",
    ).bind(manifestJson, totalSize, fileCount, now, version.id),
    env.DB.prepare(
      "UPDATE artifacts SET current_version_id = ?, updated_at = ? WHERE id = ?",
    ).bind(version.id, now, version.artifact_id),
  ]);
}

// Remove an unfinished version and every byte it uploaded. Complete versions
// are never touched: the SQL guard makes a stray call a no-op on the row, and
// the object listing is scoped to the version's own prefix.
export async function purgeVersion(
  env: Env,
  version: { id: string; org_id: string; artifact_id: string },
): Promise<number> {
  const files = await env.DB.prepare(
    "SELECT storage_key FROM artifact_files WHERE version_id = ?",
  )
    .bind(version.id)
    .all<{ storage_key: string }>();
  const keys = new Set((files.results || []).map((row) => row.storage_key));
  const prefix = `orgs/${version.org_id}/artifacts/${version.artifact_id}/versions/${version.id}/`;
  let cursor: string | undefined;
  do {
    const listing = await env.BUCKET.list(
      cursor ? { prefix, cursor } : { prefix },
    );
    for (const object of listing.objects) keys.add(object.key);
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
  const all = [...keys];
  for (let i = 0; i < all.length; i += 1000)
    await env.BUCKET.delete(all.slice(i, i + 1000));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM artifact_files WHERE version_id = ?").bind(
      version.id,
    ),
    env.DB.prepare(
      "DELETE FROM artifact_versions WHERE id = ? AND status != 'complete'",
    ).bind(version.id),
  ]);
  return all.length;
}

// Comment tallies ride along so an agent can spot "which artifacts have open
// feedback" from the plain list call without a per-artifact round trip.
export async function listArtifactsForOrg(
  env: Env,
  orgId: string,
): Promise<(Artifact & { comment_count: number; open_comments: number })[]> {
  const res = await env.DB.prepare(
    `SELECT a.*,
      COUNT(DISTINCT c.id) AS comment_count,
      COUNT(DISTINCT CASE
        WHEN c.parent_comment_id IS NULL AND c.resolved_at IS NULL THEN c.id
        ELSE NULL
      END) AS open_comments
     FROM artifacts a
     LEFT JOIN comments c ON c.artifact_id = a.id AND c.deleted_at IS NULL
     WHERE a.org_id = ?
     GROUP BY a.id
     ORDER BY a.updated_at DESC`,
  )
    .bind(orgId)
    .all<Artifact & { comment_count: number; open_comments: number }>();
  return res.results || [];
}

export async function updateArtifactAccess(
  env: Env,
  artifact: Artifact,
  title: string | null,
  gateLevel: GateLevel | null,
  allowlistJson: string | null | undefined,
): Promise<Artifact> {
  const now = Math.max(nowSec(), Number(artifact.updated_at || 0) + 1);
  await env.DB.prepare(
    "UPDATE artifacts SET title = COALESCE(?, title), gate_level = COALESCE(?, gate_level), allowlist_json = COALESCE(?, allowlist_json), updated_at = ? WHERE id = ?",
  )
    .bind(
      title,
      gateLevel,
      allowlistJson === undefined ? null : allowlistJson,
      now,
      artifact.id,
    )
    .run();
  return (await getArtifactById(env, artifact.id)) as Artifact;
}

// Private feedback on or off. Only new threads follow the new mode: threads
// written while private stay private (comments.private_to).
export async function updateArtifactFeedback(
  env: Env,
  artifact: Artifact,
  mode: FeedbackMode,
): Promise<Artifact> {
  const now = Math.max(nowSec(), Number(artifact.updated_at || 0) + 1);
  await env.DB.prepare(
    "UPDATE artifacts SET feedback_mode = ?, updated_at = ? WHERE id = ?",
  )
    .bind(mode, now, artifact.id)
    .run();
  return (await getArtifactById(env, artifact.id)) as Artifact;
}

// Bar or dock (shell.ts). Takes effect on the next page load.
export async function updateArtifactControls(
  env: Env,
  artifact: Artifact,
  mode: ControlsMode,
): Promise<Artifact> {
  const now = Math.max(nowSec(), Number(artifact.updated_at || 0) + 1);
  await env.DB.prepare(
    "UPDATE artifacts SET controls_mode = ?, updated_at = ? WHERE id = ?",
  )
    .bind(mode, now, artifact.id)
    .run();
  return (await getArtifactById(env, artifact.id)) as Artifact;
}

export async function updateArtifactPreview(
  env: Env,
  artifact: Artifact,
  title: string | undefined,
  description: string | null | undefined,
): Promise<Artifact> {
  const nextTitle = title === undefined ? artifact.title : title.trim();
  if (!nextTitle) throw new Error("title is required");
  if (nextTitle.length > 160)
    throw new Error("title must be 160 characters or fewer");
  if (description && description.length > 200)
    throw new Error("description must be 200 characters or fewer");
  const nextDescription =
    description === undefined ? artifact.description : description;
  // A version publish and a metadata edit may land in the same second. Keep
  // the revision monotonic so the immutable image URL always changes.
  const updatedAt = Math.max(nowSec(), Number(artifact.updated_at || 0) + 1);
  await env.DB.prepare(
    "UPDATE artifacts SET title = ?, description = ?, updated_at = ? WHERE id = ?",
  )
    .bind(nextTitle, nextDescription, updatedAt, artifact.id)
    .run();
  return (await getArtifactById(env, artifact.id)) as Artifact;
}

// Permanent removal. Purge R2 first so a failed sweep leaves the artifact row
// behind and a retry can finish the job; then drop D1 rows children-first in
// one transaction. Moderation and super-admin audit events are kept. Keys come
// from artifact_files (files may live under another org's prefix after a
// workspace transfer) plus a sweep of the canonical prefix for interrupted
// upload leftovers.
export async function deleteArtifact(
  env: Env,
  artifact: Artifact,
): Promise<void> {
  const files = await env.DB.prepare(
    `SELECT DISTINCT storage_key FROM artifact_files
     WHERE version_id IN (SELECT id FROM artifact_versions WHERE artifact_id = ?)`,
  )
    .bind(artifact.id)
    .all<{ storage_key: string }>();
  const keys = new Set((files.results || []).map((row) => row.storage_key));
  const prefix = `orgs/${artifact.org_id}/artifacts/${artifact.id}/`;
  let cursor: string | undefined;
  do {
    const listing = await env.BUCKET.list(
      cursor ? { prefix, cursor } : { prefix },
    );
    for (const object of listing.objects) keys.add(object.key);
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
  const all = [...keys];
  for (let i = 0; i < all.length; i += 1000)
    await env.BUCKET.delete(all.slice(i, i + 1000));
  const byArtifact = (sql: string) => env.DB.prepare(sql).bind(artifact.id);
  await env.DB.batch([
    byArtifact(
      `DELETE FROM artifact_files
       WHERE version_id IN (SELECT id FROM artifact_versions WHERE artifact_id = ?)`,
    ),
    byArtifact("DELETE FROM artifact_versions WHERE artifact_id = ?"),
    byArtifact("DELETE FROM comments WHERE artifact_id = ?"),
    byArtifact("DELETE FROM viewer_tokens WHERE artifact_id = ?"),
    byArtifact("DELETE FROM delegated_tokens WHERE artifact_id = ?"),
    byArtifact("DELETE FROM views WHERE artifact_id = ?"),
    byArtifact("DELETE FROM share_links WHERE artifact_id = ?"),
    byArtifact("DELETE FROM legacy_artifact_paths WHERE artifact_id = ?"),
    byArtifact("DELETE FROM artifact_upstreams WHERE artifact_id = ?"),
    byArtifact("DELETE FROM artifacts WHERE id = ?"),
  ]);
}

// One optional HTTPS backend per artifact, reached by gated viewers through the
// reserved `_api/` path (see upstream.ts). The secret is forwarded as a bearer
// token and is never returned by any API response.
export async function getArtifactUpstream(
  env: Env,
  artifactId: string,
): Promise<ArtifactUpstream | null> {
  return env.DB.prepare(
    "SELECT * FROM artifact_upstreams WHERE artifact_id = ?",
  )
    .bind(artifactId)
    .first<ArtifactUpstream>();
}

export async function setArtifactUpstream(
  env: Env,
  artifact: Artifact,
  baseUrl: string,
  secret: string | null,
  createdBy: string | null,
): Promise<ArtifactUpstream> {
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO artifact_upstreams (artifact_id, base_url, secret, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(artifact_id) DO UPDATE SET
       base_url = excluded.base_url,
       secret = excluded.secret,
       updated_at = excluded.updated_at`,
  )
    .bind(artifact.id, baseUrl, secret, createdBy, now, now)
    .run();
  return (await getArtifactUpstream(env, artifact.id)) as ArtifactUpstream;
}

export async function clearArtifactUpstream(
  env: Env,
  artifact: Artifact,
): Promise<void> {
  await env.DB.prepare("DELETE FROM artifact_upstreams WHERE artifact_id = ?")
    .bind(artifact.id)
    .run();
}

// Columns returned for every share-link read; the passcode hash and salt
// only ever leave the table for verification (getShareLink), never for
// listings that reach an API response.
const SHARE_LINK_COLUMNS =
  "id, artifact_id, kind, label, recipient_email, recipient_label, max_opens, open_count, last_opened_at, expires_at, revoked_at, created_by, created_at";

export interface CreateShareLinkInput {
  kind: ShareLinkKind;
  label: string | null;
  recipientEmail: string | null;
  recipientLabel: string | null;
  // Already hashed (see links.ts); null for every kind but password.
  passwordHash: string | null;
  passwordSalt: string | null;
  expiresAt: number | null;
  maxOpens: number | null;
}

export async function createShareLink(
  env: Env,
  artifact: Artifact,
  creator: Creator,
  input: CreateShareLinkInput,
): Promise<ShareLink> {
  const id = randomId("sh").slice(3, 19);
  const now = nowSec();
  await env.DB.prepare(
    `INSERT INTO share_links
      (id, artifact_id, kind, label, recipient_email, recipient_label, password_hash, password_salt, max_opens, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      artifact.id,
      input.kind,
      input.label,
      input.recipientEmail,
      input.recipientLabel,
      input.passwordHash,
      input.passwordSalt,
      input.maxOpens,
      input.expiresAt,
      creator.sub,
      now,
    )
    .run();
  return {
    id,
    artifact_id: artifact.id,
    kind: input.kind,
    label: input.label,
    recipient_email: input.recipientEmail,
    recipient_label: input.recipientLabel,
    max_opens: input.maxOpens,
    open_count: 0,
    last_opened_at: null,
    expires_at: input.expiresAt,
    revoked_at: null,
    created_by: creator.sub,
    created_at: now,
  };
}

// The one read that carries the hash and salt: the gate needs them to verify
// a passcode. Scoped to the artifact so a link id can never be replayed
// against another artifact.
export async function getShareLink(
  env: Env,
  artifactId: string,
  id: string,
): Promise<ShareLink | null> {
  if (!id) return null;
  return env.DB.prepare(
    `SELECT ${SHARE_LINK_COLUMNS}, password_hash, password_salt
     FROM share_links WHERE id = ? AND artifact_id = ?`,
  )
    .bind(id, artifactId)
    .first<ShareLink>();
}

export async function listShareLinks(
  env: Env,
  artifactId: string,
): Promise<ShareLink[]> {
  const res = await env.DB.prepare(
    `SELECT ${SHARE_LINK_COLUMNS.split(", ")
      .map((c) => `sl.${c}`)
      .join(", ")}, COUNT(v.id) AS view_count
     FROM share_links sl
     LEFT JOIN views v ON v.share_link_id = sl.id
     WHERE sl.artifact_id = ?
     GROUP BY sl.id
     ORDER BY sl.created_at DESC`,
  )
    .bind(artifactId)
    .all<ShareLink>();
  return res.results || [];
}

export async function revokeShareLink(
  env: Env,
  artifactId: string,
  id: string,
): Promise<boolean> {
  const result = await env.DB.prepare(
    "UPDATE share_links SET revoked_at = ? WHERE id = ? AND artifact_id = ? AND revoked_at IS NULL",
  )
    .bind(nowSec(), id, artifactId)
    .run();
  return result.meta.changes > 0;
}

// One open per viewer session (the gate pass), never per asset request.
export async function recordShareLinkOpen(
  env: Env,
  artifactId: string,
  id: string,
): Promise<boolean> {
  const now = nowSec();
  const claimed = await env.DB.prepare(
    `UPDATE share_links SET open_count = open_count + 1, last_opened_at = ?
     WHERE id = ? AND artifact_id = ? AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at >= ?)
       AND (max_opens IS NULL OR max_opens <= 0 OR open_count < max_opens)`,
  )
    .bind(now, id, artifactId, now)
    .run();
  return claimed.meta.changes === 1;
}

// The viewer's IP, hashed and truncated: enough to tell two visitors apart,
// never enough to name one.
export async function viewerIpHash(request: Request): Promise<string | null> {
  const ip = request.headers.get("CF-Connecting-IP") || "";
  return ip ? (await sha256Hex(ip)).slice(0, 32) : null;
}

// kind (human / agent / automation) and source (gate / link / public /
// session) are decided by the caller at insert time: see views.ts. The
// dashboard counts people by kind, so a row is never re-judged later.
export async function insertView(
  env: Env,
  artifact: Artifact,
  shareLinkId: string | null,
  email: string,
  verified: boolean,
  request: Request,
  meta: { kind: ViewKind; source: ViewSource | null },
): Promise<number> {
  const ua = request.headers.get("User-Agent");
  const referrer = request.headers.get("Referer");
  const ipHash = await viewerIpHash(request);
  const result = await env.DB.prepare(
    "INSERT INTO views (artifact_id, version_id, share_link_id, email, verified, ip_hash, ua, referrer, ts, kind, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      artifact.id,
      artifact.current_version_id,
      shareLinkId,
      email,
      verified ? 1 : 0,
      ipHash,
      ua,
      referrer,
      nowSec(),
      meta.kind,
      meta.source,
    )
    .run();
  return Number(result.meta.last_row_id);
}

// Re-home rows written under synthetic pre-organization org ids (see
// publisherFallbackOrgIds in auth.ts) into the user's real WorkOS org. Runs
// from both onboarding paths; a no-op when nothing was written under a
// fallback id.
export async function migratePublisherDataToOrg(
  env: Env,
  fromOrgIds: string[],
  toOrgId: string,
  userId: string,
): Promise<void> {
  const unique = [...new Set(fromOrgIds.filter((id) => id && id !== toOrgId))];
  const now = nowSec();
  for (const fromOrgId of unique) {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE artifact_versions SET org_id = ?, created_by = ? WHERE org_id = ?",
      ).bind(toOrgId, userId, fromOrgId),
      env.DB.prepare(
        `UPDATE share_links
         SET created_by = ?
         WHERE artifact_id IN (SELECT id FROM artifacts WHERE org_id = ?)`,
      ).bind(userId, fromOrgId),
      env.DB.prepare(
        "UPDATE artifacts SET org_id = ?, created_by = ?, updated_at = ? WHERE org_id = ?",
      ).bind(toOrgId, userId, now, fromOrgId),
    ]);
  }
}
