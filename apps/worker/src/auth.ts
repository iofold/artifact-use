import { createRemoteJWKSet, jwtVerify } from "jose";
import type {
  Creator,
  CreatorToken,
  Env,
  TokenScope,
  UploadSession,
  ViewerSession,
} from "./types";
import { bearerToken, error, json, nowSec, randomId, sha256Hex } from "./util";
import {
  WORKSPACE_HEADER,
  WorkspaceError,
  resolveWorkspaceOrg,
  workspaceForbiddenError,
  workspaceRequiredError,
} from "./workspaces";
import {
  ensurePublisherOrganization,
  stringClaim,
  workosApiMaybe,
} from "./workos";
import { migratePublisherDataToOrg } from "./db";

let jwksCache: ReturnType<typeof createRemoteJWKSet> | null = null;
let jwksUrlCache = "";
// Creator tokens minted before migration 0025: au_creator_<payload>.<signature>,
// about 520 characters, verified by signature. Still accepted until they expire.
export const CREATOR_TOKEN_PREFIX = "au_creator_";
// Creator tokens since: au_ and 32 random letters and digits (about 190 bits).
// Only the hash is stored (creator_tokens.token_hash).
const SHORT_CREATOR_TOKEN_RE = /^au_[0-9A-Za-z]{32}$/;
// "Hand to your agent" tokens: auv_ and 32 random letters and digits
// (delegated_tokens).
const DELEGATED_TOKEN_RE = /^auv_[0-9A-Za-z]{32}$/;

export function isCreatorToken(token: string): boolean {
  return (
    token.startsWith(CREATOR_TOKEN_PREFIX) || SHORT_CREATOR_TOKEN_RE.test(token)
  );
}

const TOKEN_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Letters and digits only, so a double-click selects the whole token. Bytes
// of 248 and above are thrown away: 248 is the largest multiple of 62 a byte
// can hold, and keeping the rest would favour the first eight characters.
function randomTokenBody(length: number): string {
  let out = "";
  while (out.length < length) {
    const bytes = new Uint8Array(length * 2);
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b >= 248) continue;
      out += TOKEN_ALPHABET[b % 62];
      if (out.length === length) break;
    }
  }
  return out;
}
export const DEFAULT_TOKEN_DAYS = 90;
export const ADMIN_CSRF_COOKIE = "__Host-au_admin_csrf";

type AdminCsrfPayload = {
  typ: "admin_csrf";
  session_hash: string;
  nonce: string;
  exp: number;
};

function getJwks(env: Env): ReturnType<typeof createRemoteJWKSet> {
  if (!jwksCache || jwksUrlCache !== env.WORKOS_JWKS_URL) {
    jwksUrlCache = env.WORKOS_JWKS_URL;
    jwksCache = createRemoteJWKSet(new URL(env.WORKOS_JWKS_URL));
  }
  return jwksCache;
}

export interface CreatorAuthOptions {
  // Identity-only routes (/api/v1/me, /api/v1/workspaces, the MCP envelope)
  // skip the workspace-required check for user-scoped tokens; every artifact
  // and publish route keeps it so a multi-workspace credential always names
  // its target workspace explicitly.
  laxWorkspace?: boolean;
}

export async function getCreator(
  request: Request,
  env: Env,
  opts: CreatorAuthOptions = {},
): Promise<Creator | null> {
  const token = bearerToken(request);
  if (!token) return null;
  if (env.DEV_AUTH_TOKEN && token === env.DEV_AUTH_TOKEN) {
    const sub = env.DEV_AUTH_USER_ID || "";
    if (!isWorkosUserId(sub)) {
      throw new Error(
        "DEV_AUTH_USER_ID must be set to a WorkOS user id when DEV_AUTH_TOKEN is used",
      );
    }
    const email = env.DEV_AUTH_EMAIL || null;
    return applyWorkspace(
      request,
      env,
      {
        sub,
        orgId:
          env.DEV_AUTH_ORG_ID ||
          (await defaultWorkosOrgForUser(env, sub)) ||
          userScopedOrgId(sub),
        email,
        permissions: new Set([
          "artifacts:publish",
          "artifacts:read",
          "artifacts:manage_access",
          "artifacts:view_stats",
          "artifacts:admin",
        ]),
        raw: { dev: true },
      },
      opts,
    );
  }
  if (isCreatorToken(token)) {
    const inspected = await inspectCreatorToken(token, env);
    if (!inspected.creator) throw new CreatorTokenError(inspected.reason);
    return applyWorkspace(request, env, inspected.creator, opts);
  }
  const verified = await jwtVerify(token, getJwks(env), {
    issuer: env.WORKOS_ISSUER,
    audience: env.WORKOS_AUDIENCE,
  });
  const claims = verified.payload as Record<string, unknown>;
  const sub = String(claims.sub || "");
  if (!sub) throw new Error("WorkOS token is missing sub");
  if (!isWorkosUserId(sub))
    throw new Error("WorkOS token subject must be a WorkOS user id");
  const rawOrgId = String(
    claims.org_id || claims.organization_id || claims.orgId || "",
  );
  const email = typeof claims.email === "string" ? claims.email : null;
  const orgId =
    rawOrgId ||
    (await defaultWorkosOrgForUser(env, sub)) ||
    (await provisionCreatorOrg(env, sub, email)) ||
    userScopedOrgId(sub);
  const permissions = new Set<string>();
  for (const claimName of ["permissions", "scope", "scp", "roles", "role"]) {
    for (const value of extractStringArray(claims[claimName])) {
      permissions.add(value);
    }
  }
  return applyWorkspace(
    request,
    env,
    { sub, orgId, email, permissions, raw: claims },
    opts,
  );
}

// Resolve the per-request workspace selection against the identity's scope.
// Org-pinned creator tokens may only name their own workspace; user-scoped
// creator tokens must name one (membership-validated); OAuth/JWT and dev
// identities may optionally select any workspace they are a member of.
async function applyWorkspace(
  request: Request,
  env: Env,
  creator: Creator,
  opts: CreatorAuthOptions,
): Promise<Creator> {
  const requested = (request.headers.get(WORKSPACE_HEADER) || "").trim();
  if (creator.tokenScope === "user") {
    if (!requested) {
      if (opts.laxWorkspace) return creator;
      throw workspaceRequiredError();
    }
    const orgId = await resolveWorkspaceOrg(env, creator.sub, requested);
    return { ...creator, orgId, workspaceSelected: true };
  }
  if (!requested) {
    if (env.WORKOS_API_KEY && !opts.laxWorkspace && !creator.raw.dev)
      await resolveWorkspaceOrg(env, creator.sub, creator.orgId);
    return creator;
  }
  if (creator.tokenScope === "org") {
    const resolved = /^org_[A-Za-z0-9]+$/.test(requested)
      ? requested
      : await resolveWorkspaceOrg(env, creator.sub, requested);
    if (resolved !== creator.orgId) throw workspaceForbiddenError(requested);
    if (env.WORKOS_API_KEY)
      await resolveWorkspaceOrg(env, creator.sub, creator.orgId);
    return { ...creator, workspaceSelected: true };
  }
  // Dev identity without a WorkOS backend: trust the requested value so local
  // and staging environments can exercise workspace flows.
  if (creator.raw.dev && !env.WORKOS_API_KEY) {
    return { ...creator, orgId: requested, workspaceSelected: true };
  }
  const orgId = await resolveWorkspaceOrg(env, creator.sub, requested);
  return { ...creator, orgId, workspaceSelected: true };
}

export function requirePermission(
  creator: Creator,
  env: Env,
  permission: string,
): void {
  if (
    creator.permissions.has(permission) ||
    creator.permissions.has("artifacts:admin")
  )
    return;
  const accepted = configuredScopes(env, permission);
  if (accepted.some((scope) => creator.permissions.has(scope))) {
    return;
  }
  throw new Error(`missing permission: ${permission}`);
}

export function unauthorized(env: Env): Response {
  return authRequired(env, "unauthorized", "Bearer token required");
}

export function authRequired(
  env: Env,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  // RFC 6750 only knows invalid_token/insufficient_scope; the JSON body
  // carries the precise code (token_expired, token_revoked, ...).
  const bearerError =
    code === "unauthorized" ? "unauthorized" : "invalid_token";
  return json(
    { error: { code, message, ...extra } },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": [
          `Bearer error="${bearerError}"`,
          `error_description="${headerSafe(message)}"`,
          `resource_metadata="${env.SITE_BASE_URL}/.well-known/oauth-protected-resource"`,
        ].join(", "),
      },
    },
  );
}

// A header value is one line of printable ASCII. An error message that is not
// (a database error quoting a multi-line statement) used to make building the
// 401 throw, and the caller got a 500 instead.
function headerSafe(message: string): string {
  return message
    .replace(/\s+/g, " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .replaceAll('"', "'")
    .slice(0, 300);
}

export function oauthResource(env: Env): string {
  return env.WORKOS_AUDIENCE || `${env.SITE_BASE_URL}/mcp`;
}

export function supportedScopes(env: Env): string[] {
  return configuredScopes(env, "all");
}

function configuredScopes(env: Env, kind: string): string[] {
  if (kind === "all") {
    return (
      splitList(env.ARTIFACT_USE_AUTH_SCOPES) || [
        "openid",
        "profile",
        "email",
        "offline_access",
        "artifacts:publish",
        "artifacts:read",
        "artifacts:manage_access",
        "artifacts:view_stats",
      ]
    );
  }
  if (kind === "artifacts:read" || kind === "artifacts:view_stats") {
    return (
      splitList(env.ARTIFACT_USE_READ_SCOPES) || [
        "artifacts:read",
        "artifacts:view_stats",
        "artifacts:admin",
      ]
    );
  }
  return (
    splitList(env.ARTIFACT_USE_WRITE_SCOPES) || [
      "artifacts:publish",
      "artifacts:manage_access",
      "artifacts:admin",
    ]
  );
}

function splitList(value?: string): string[] | null {
  if (!value) return null;
  return value
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function extractStringArray(value: unknown): string[] {
  if (typeof value === "string") return splitList(value) || [];
  if (Array.isArray(value))
    return value.flatMap((item) => extractStringArray(item));
  return [];
}

async function defaultWorkosOrgForUser(
  env: Env,
  userId: string,
): Promise<string | null> {
  if (!env.WORKOS_API_KEY || !isWorkosUserId(userId)) return null;
  const organization = await workosApiMaybe(
    env,
    `/organizations/external_id/${encodeURIComponent(`artifact-use:${userId}`)}`,
  );
  return stringClaim(organization?.id);
}

// A creator whose token carries no org claim and who has no per-user WorkOS
// org yet is on their first credentialed request — typically MCP OAuth
// onboarding, which never runs the browser /callback bootstrap. Provision the
// same per-user organization the browser flow creates and re-home anything
// already written under the synthetic fallback ids. Never throws: on a WorkOS
// failure the caller falls back to userScopedOrgId and the next request heals.
async function provisionCreatorOrg(
  env: Env,
  sub: string,
  email: string | null,
): Promise<string | null> {
  if (!env.WORKOS_API_KEY) return null;
  try {
    const orgId = await ensurePublisherOrganization(env, sub, email, "");
    if (orgId)
      await migratePublisherDataToOrg(
        env,
        publisherFallbackOrgIds(sub, email),
        orgId,
        sub,
      );
    return orgId;
  } catch {
    return null;
  }
}

export function isWorkosUserId(value: string): boolean {
  return /^user_[A-Za-z0-9]+$/.test(value);
}

// Synthetic org ids a publisher's rows may have been written under before
// their real WorkOS org existed, oldest scheme first. Kept in sync with
// userScopedOrgId/legacy formats; migratePublisherDataToOrg drains them.
export function publisherFallbackOrgIds(
  userId: string,
  email: string | null,
): string[] {
  return [
    userId ? `user:${userId}` : "",
    userId ? userScopedOrgId(userId) : "",
    email ? `email:${email}` : "",
  ].filter(Boolean);
}

// Historical format: subs are always "user_..." WorkOS ids, so this yields a
// doubled "user_user_..." prefix. The value is persisted in existing rows and
// listed in publisherFallbackOrgIds — do not change the format.
export function userScopedOrgId(sub: string): string {
  return `user_${sub.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function base64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function fromBase64Url(s: string): Uint8Array {
  const padded = s
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(padded);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(data),
  );
  return base64Url(new Uint8Array(sig));
}

// Generic HMAC token layer shared by viewer sessions, upload tokens, and
// publisher sessions. Deliberately does NOT check exp or typ — each wrapper
// enforces its own claims, which is the only defense against cross-type token
// confusion since every type is signed with the same SESSION_SECRET.
export async function signPayload(payload: unknown, env: Env): Promise<string> {
  const encoded = base64Url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${encoded}.${await hmac(env.SESSION_SECRET, encoded)}`;
}

export async function verifyPayload<T>(
  raw: string,
  env: Env,
): Promise<T | null> {
  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return null;
  if ((await hmac(env.SESSION_SECRET, payload)) !== sig) return null;
  return JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as T;
}

export async function issueAdminCsrfToken(
  rawPublisherSession: string,
  sessionExpiresAt: number,
  env: Env,
): Promise<{ token: string; cookie: string }> {
  const exp = Math.max(nowSec(), Math.floor(sessionExpiresAt));
  const token = await signPayload(
    {
      typ: "admin_csrf",
      session_hash: await sha256Hex(rawPublisherSession),
      nonce: randomId("csrf"),
      exp,
    } satisfies AdminCsrfPayload,
    env,
  );
  const maxAge = Math.max(0, exp - nowSec());
  return {
    token,
    cookie: `${ADMIN_CSRF_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Strict`,
  };
}

export async function verifyAdminCsrf(
  request: Request,
  rawPublisherSession: string,
  env: Env,
): Promise<boolean> {
  const cookieToken = readCookie(request, ADMIN_CSRF_COOKIE);
  const headerToken = request.headers.get("X-CSRF-Token");
  if (!cookieToken || !headerToken || cookieToken !== headerToken) return false;

  try {
    const payload = await verifyPayload<AdminCsrfPayload>(cookieToken, env);
    if (!payload || payload.typ !== "admin_csrf") return false;
    if (!payload.exp || payload.exp < nowSec()) return false;
    if (!payload.nonce || !payload.session_hash) return false;
    return payload.session_hash === (await sha256Hex(rawPublisherSession));
  } catch {
    return false;
  }
}

export function expireAdminCsrfCookie(): string {
  return `${ADMIN_CSRF_COOKIE}=; Path=/; Max-Age=0; Secure; SameSite=Strict`;
}

export async function signViewerSession(
  session: ViewerSession,
  env: Env,
): Promise<string> {
  return signPayload(session, env);
}

export async function signCreatorToken(
  session: CreatorToken,
  env: Env,
): Promise<string> {
  return `${CREATOR_TOKEN_PREFIX}${await signPayload(session, env)}`;
}

export const CREATOR_TOKEN_PERMISSIONS = [
  "artifacts:publish",
  "artifacts:read",
  "artifacts:manage_access",
  "artifacts:view_stats",
];

// Mint a creator bearer token: a short random string whose hash is the key of
// its registry row. The row is what the token means (who, which workspace,
// until when) and where it is revoked.
export async function mintCreatorToken(
  env: Env,
  input: {
    sub: string;
    orgId: string;
    email: string | null;
    label: string | null;
    source: "admin" | "api" | "connect" | "quick";
    expiresDays: number;
    scope?: TokenScope;
  },
): Promise<{ token: string; id: string; expiresAt: number }> {
  // 30 days forced every active creator to re-mint monthly; revocation (not
  // expiry) is the safety lever, so the default is 90 with a one-year cap.
  const days = Math.max(
    1,
    Math.min(365, Math.floor(input.expiresDays || DEFAULT_TOKEN_DAYS)),
  );
  const scope: TokenScope = input.scope === "user" ? "user" : "org";
  const now = nowSec();
  const expiresAt = now + days * 86400;
  const id = randomId("crt");
  const token = `au_${randomTokenBody(32)}`;
  await env.DB.prepare(
    `INSERT INTO creator_tokens (id, org_id, user_id, label, source, scope, created_at, expires_at, token_hash, email)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.orgId,
      input.sub,
      input.label,
      input.source,
      scope,
      now,
      expiresAt,
      await sha256Hex(token),
      input.email,
    )
    .run();
  return { token, id, expiresAt };
}

export type CreatorTokenFailure = "expired" | "revoked" | "invalid";

// An expired token used to be indistinguishable from a forged one: the agent
// saw the same transport 401 either way and the operator's own runtime ran
// three weeks on a dead token. The reason now travels to the caller.
export class CreatorTokenError extends Error {
  readonly reason: CreatorTokenFailure;
  constructor(reason: CreatorTokenFailure) {
    super(
      reason === "expired"
        ? "Artifact Use creator token has expired"
        : reason === "revoked"
          ? "Artifact Use creator token was revoked"
          : "Artifact Use creator token is invalid",
    );
    this.name = "CreatorTokenError";
    this.reason = reason;
  }
}

// last_used_at is written at most once per five minutes per token so a busy
// agent does not turn every request into a D1 write.
const LAST_USED_WRITE_INTERVAL_SEC = 5 * 60;

export async function verifyCreatorToken(
  raw: string,
  env: Env,
): Promise<Creator | null> {
  return (await inspectCreatorToken(raw, env)).creator;
}

export async function inspectCreatorToken(
  raw: string,
  env: Env,
): Promise<
  | { creator: Creator; reason?: undefined }
  | { creator: null; reason: CreatorTokenFailure }
> {
  const invalid = { creator: null, reason: "invalid" as const };
  if (SHORT_CREATOR_TOKEN_RE.test(raw))
    return inspectShortCreatorToken(raw, env);
  if (!raw.startsWith(CREATOR_TOKEN_PREFIX)) return invalid;
  const decoded = await verifyPayload<CreatorToken>(
    raw.slice(CREATOR_TOKEN_PREFIX.length),
    env,
  );
  if (!decoded || decoded.typ !== "creator") return invalid;
  if (!decoded.sub || !decoded.org_id) return invalid;
  const now = nowSec();
  if (!decoded.exp || decoded.exp < now)
    return { creator: null, reason: "expired" };
  // Tokens minted since the registry exists carry a jti and honor revocation.
  // A missing registry row is not a failure: the signature already proves
  // authenticity, and local/dev databases may not share the registry.
  if (decoded.jti) {
    const row = await env.DB.prepare(
      "SELECT revoked_at, last_used_at FROM creator_tokens WHERE id = ?",
    )
      .bind(decoded.jti)
      .first<{ revoked_at: number | null; last_used_at: number | null }>();
    if (row?.revoked_at) return { creator: null, reason: "revoked" };
    if (row) await touchCreatorToken(env, decoded.jti, row.last_used_at, now);
  }
  return { creator: creatorFromToken(decoded) };
}

// A short token is only as good as its row: no row, no token.
async function inspectShortCreatorToken(
  raw: string,
  env: Env,
): Promise<
  | { creator: Creator; reason?: undefined }
  | { creator: null; reason: CreatorTokenFailure }
> {
  const row = await env.DB.prepare(
    `SELECT id, org_id, user_id, label, scope, email, created_at, expires_at, revoked_at, last_used_at
     FROM creator_tokens WHERE token_hash = ?`,
  )
    .bind(await sha256Hex(raw))
    .first<{
      id: string;
      org_id: string;
      user_id: string;
      label: string | null;
      scope: string | null;
      email: string | null;
      created_at: number;
      expires_at: number;
      revoked_at: number | null;
      last_used_at: number | null;
    }>();
  if (!row || !row.user_id || !row.org_id)
    return { creator: null, reason: "invalid" };
  if (row.revoked_at) return { creator: null, reason: "revoked" };
  const now = nowSec();
  if (!row.expires_at || Number(row.expires_at) < now)
    return { creator: null, reason: "expired" };
  await touchCreatorToken(env, row.id, row.last_used_at, now);
  return {
    creator: creatorFromToken({
      typ: "creator",
      jti: row.id,
      sub: row.user_id,
      org_id: row.org_id,
      scope: row.scope === "user" ? "user" : "org",
      email: row.email,
      name: row.label || "Agent token",
      permissions: CREATOR_TOKEN_PERMISSIONS,
      iat: Number(row.created_at),
      exp: Number(row.expires_at),
    }),
  };
}

async function touchCreatorToken(
  env: Env,
  id: string,
  lastUsedAt: number | null,
  now: number,
): Promise<void> {
  if (lastUsedAt && now - Number(lastUsedAt) <= LAST_USED_WRITE_INTERVAL_SEC)
    return;
  try {
    await env.DB.prepare(
      "UPDATE creator_tokens SET last_used_at = ? WHERE id = ?",
    )
      .bind(now, id)
      .run();
  } catch {
    // Usage bookkeeping must never fail authentication.
  }
}

function creatorFromToken(decoded: CreatorToken): Creator {
  return {
    sub: decoded.sub,
    orgId: decoded.org_id,
    email: decoded.email || null,
    permissions: new Set(
      Array.isArray(decoded.permissions) ? decoded.permissions : [],
    ),
    tokenScope: decoded.scope === "user" ? "user" : "org",
    raw: {
      creator_token: true,
      token_id: decoded.jti || null,
      name: decoded.name || null,
      scope: decoded.scope === "user" ? "user" : "org",
      iat: decoded.iat,
      exp: decoded.exp,
    },
  };
}

// "Hand to your agent": a short token that stands for a delegated viewer
// session. The session lives in the row, so the token in a pasted prompt is
// 36 characters instead of a signed copy of the session.
export async function mintDelegatedToken(
  env: Env,
  session: ViewerSession,
): Promise<string> {
  const token = `auv_${randomTokenBody(32)}`;
  await env.DB.prepare(
    `INSERT INTO delegated_tokens (token_hash, artifact_id, session_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(
      await sha256Hex(token),
      session.artifact_id,
      JSON.stringify(session),
      nowSec(),
      session.exp,
    )
    .run();
  return token;
}

async function delegatedSession(
  raw: string,
  env: Env,
): Promise<ViewerSession | null> {
  const row = await env.DB.prepare(
    "SELECT artifact_id, session_json, expires_at FROM delegated_tokens WHERE token_hash = ?",
  )
    .bind(await sha256Hex(raw))
    .first<{ artifact_id: string; session_json: string; expires_at: number }>();
  if (!row || Number(row.expires_at) < nowSec()) return null;
  let session: ViewerSession;
  try {
    session = JSON.parse(row.session_json) as ViewerSession;
  } catch {
    return null;
  }
  // The row's own columns are the limits; the JSON cannot widen them.
  if (session.artifact_id !== row.artifact_id) return null;
  if (typeof session.email !== "string" || !session.agent) return null;
  return { ...session, exp: Math.min(session.exp, Number(row.expires_at)) };
}

export async function verifyViewerSession(
  raw: string,
  env: Env,
): Promise<ViewerSession | null> {
  if (DELEGATED_TOKEN_RE.test(raw)) return delegatedSession(raw, env);
  const decoded = await verifyPayload<ViewerSession & { typ?: unknown }>(
    raw,
    env,
  );
  if (!decoded || !decoded.exp || decoded.exp < nowSec()) return null;
  // Viewer sessions carry no `typ`; every other payload signed with this
  // secret does (publisher, upload, gate state, consent, viewer identity),
  // and some of them name an artifact_id too.
  if (decoded.typ !== undefined || typeof decoded.email !== "string")
    return null;
  return decoded;
}

export async function signUploadToken(
  session: UploadSession,
  env: Env,
): Promise<string> {
  return signPayload(session, env);
}

export async function verifyUploadToken(
  raw: string,
  env: Env,
): Promise<UploadSession | null> {
  const decoded = await verifyPayload<UploadSession>(raw, env);
  if (!decoded || decoded.typ !== "artifact_upload") return null;
  if (!decoded.version_id || !decoded.org_id) return null;
  if (!decoded.exp || decoded.exp < nowSec()) return null;
  return decoded;
}

export function readCookie(request: Request, name: string): string | null {
  const cookie = request.headers.get("Cookie") || "";
  for (const part of cookie.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

export function viewerCookieName(artifactId: string): string {
  return `__Host-au_${artifactId.replace(/[^a-zA-Z0-9]/g, "_")}`;
}

export function setViewerCookie(name: string, value: string): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${60 * 60 * 24 * 30}; Secure; HttpOnly; SameSite=Lax`;
}

export async function safeCreator(
  request: Request,
  env: Env,
  opts: CreatorAuthOptions = {},
): Promise<Creator | Response> {
  try {
    const creator = await getCreator(request, env, opts);
    return creator || unauthorized(env);
  } catch (e) {
    if (e instanceof WorkspaceError) return error(e.status, e.code, e.message);
    if (e instanceof CreatorTokenError) {
      const renewUrl = `${env.SITE_BASE_URL.replace(/\/$/, "")}/admin/connect`;
      return authRequired(
        env,
        `token_${e.reason}`,
        e.reason === "expired"
          ? `creator token expired; ask the publisher to mint a new one at ${renewUrl}`
          : e.reason === "revoked"
            ? `creator token was revoked; ask the publisher to mint a new one at ${renewUrl}`
            : e.message,
        { renew_url: renewUrl },
      );
    }
    return authRequired(
      env,
      "invalid_token",
      e instanceof Error ? e.message : "invalid bearer token",
    );
  }
}
