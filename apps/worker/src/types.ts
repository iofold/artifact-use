export type GateLevel = "public" | "email" | "verified_email" | "allowlist";
export type FeedbackMode = "shared" | "private";
// Where the comment and share controls sit: one floating dock on the page
// itself, or a bar above a framed page (shell.ts).
export type ControlsMode = "bar" | "dock";
// What a new artifact gets when its publisher does not say. The column's own
// default is still 'bar' (migration 0024), which is what every artifact
// published before this default carries; they keep it until someone changes it.
export const DEFAULT_CONTROLS_MODE: ControlsMode = "dock";

export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  BROWSER?: BrowserRun;
  ASSETS: Fetcher;
  EMAIL?: SendEmail;
  SITE_BASE_URL: string;
  ARTIFACT_PUBLIC_PATH_PREFIX?: string;
  // Wildcard DNS/TLS host for isolated artifact origins, e.g. pages.example.com.
  ARTIFACT_HOST_SUFFIX?: string;
  // "true" keeps artifact pages running on SITE_BASE_URL when no host suffix
  // is set. Uploaded scripts then share an origin with the admin; see
  // sharedOriginArtifacts.
  ARTIFACT_SHARED_ORIGIN?: string;
  WORKOS_AUTHKIT_URL: string;
  WORKOS_AUDIENCE: string;
  WORKOS_ISSUER: string;
  WORKOS_JWKS_URL: string;
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  ARTIFACT_USE_SUPER_ADMIN_USER_IDS?: string;
  ARTIFACT_USE_DOCS_URL?: string;
  ARTIFACT_USE_PRIVACY_URL?: string;
  ARTIFACT_USE_TERMS_URL?: string;
  OPENAI_APPS_CHALLENGE_TOKEN?: string;
  ARTIFACT_USE_AUTH_SCOPES?: string;
  ARTIFACT_USE_READ_SCOPES?: string;
  ARTIFACT_USE_WRITE_SCOPES?: string;
  ABUSE_EMAIL?: string;
  MAIL_FROM?: string;
  MAIL_FROM_NAME?: string;
  // Daily feedback digest (src/digest.ts): recipients and workspaces, both
  // comma-separated; off unless both are set.
  FEEDBACK_DIGEST_TO?: string;
  FEEDBACK_DIGEST_ORGS?: string;
  FEEDBACK_DIGEST_CRON?: string;
  DEFAULT_PACKAGE_LIMIT_BYTES?: string;
  DEFAULT_FILE_LIMIT_BYTES?: string;
  DEFAULT_FILE_COUNT_LIMIT?: string;
  HTTP_MCP_INLINE_FILE_LIMIT_BYTES?: string;
  ALLOW_DEBUG_CODES?: string;
  // "true" adds "Continue with Google" (via WorkOS) to email gates. Needs
  // WORKOS_CLIENT_ID/WORKOS_API_KEY and <SITE_BASE_URL>/_au/gate/google/callback
  // registered as a WorkOS redirect URI.
  GATE_GOOGLE_SIGNIN?: string;
  SESSION_SECRET: string;
  DEV_AUTH_TOKEN?: string;
  DEV_AUTH_USER_ID?: string;
  DEV_AUTH_ORG_ID?: string;
  DEV_AUTH_EMAIL?: string;
}

export type TokenScope = "org" | "user";

export interface Creator {
  sub: string;
  orgId: string;
  email: string | null;
  permissions: Set<string>;
  raw: Record<string, unknown>;
  // Creator tokens only: 'user' tokens select a workspace per request, 'org'
  // tokens are pinned to orgId. Absent for OAuth/JWT and dev identities.
  tokenScope?: TokenScope;
  // True when orgId came from an explicit, membership-validated workspace
  // selection rather than a credential default.
  workspaceSelected?: boolean;
}

export interface CreatorToken {
  typ: "creator";
  jti?: string;
  sub: string;
  org_id: string;
  scope?: TokenScope;
  email: string | null;
  name?: string | null;
  permissions: string[];
  iat: number;
  exp: number;
}

export interface Artifact {
  id: string;
  org_id: string;
  slug: string;
  url_key: string;
  title: string;
  description: string | null;
  gate_level: GateLevel;
  allowlist_json: string | null;
  // 'private': each viewer sees only their own threads (comments.ts).
  // Optional so rows read through older projections behave as 'shared'.
  feedback_mode?: FeedbackMode | string | null;
  // Optional for the same reason; anything but 'dock' is the bar.
  controls_mode?: ControlsMode | string | null;
  current_version_id: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  status: "active" | "suspended";
  moderation_reason: string | null;
  moderated_by: string | null;
  moderated_at: number | null;
  org_suspended?: number;
  org_moderation_reason?: string | null;
}

export interface ArtifactUpstream {
  artifact_id: string;
  base_url: string;
  secret: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface ArtifactVersion {
  id: string;
  artifact_id: string;
  org_id: string;
  status: "draft" | "finalizing" | "complete" | "aborted";
  entrypoint: string;
  manifest_json: string | null;
  total_size: number;
  file_count: number;
  created_by: string;
  created_at: number;
  completed_at: number | null;
  change_note?: string | null;
}

export interface ArtifactFile {
  version_id: string;
  path: string;
  storage_key: string;
  content_type: string;
  size: number;
  sha256: string | null;
  uploaded_at: number;
}

export interface ManifestFile {
  path: string;
  content_type: string;
  size: number;
  sha256?: string | null;
}

export interface PublishManifest {
  entrypoint: string;
  files: ManifestFile[];
}

export interface ViewerSession {
  artifact_id: string;
  version_id: string | null;
  email: string;
  verified: boolean;
  view_id: number;
  exp: number;
  // Set only when a validated share link passed the gate: the link is the
  // publisher's explicit grant, so it satisfies every gate level unverified.
  link_id?: string | null;
  // Set on sessions minted by "Hand to your agent": comments written with
  // them are attributed to an agent under this label.
  agent?: string | null;
  // Workspace grant, revalidated against current membership on use.
  workspace_user_id?: string;
}

export interface UploadSession {
  typ: "artifact_upload";
  org_id: string;
  version_id: string;
  created_by: string;
  exp: number;
}

export interface PublisherSession {
  typ: "publisher";
  sub: string;
  orgId: string;
  email: string | null;
  name: string | null;
  role?: string | null;
  roles?: string[];
  permissions?: string[];
  sessionId?: string | null;
  organizationMembershipId?: string | null;
  exp: number;
}
