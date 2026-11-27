// Thin fetch layer over the worker's /admin/api/* JSON reads and the existing
// form-POST write endpoints (same-origin session cookie auth on both).

export type Me = {
  sub: string;
  orgId: string;
  email: string | null;
  name: string | null;
  superAdmin: boolean;
  teamAdmin: boolean;
  // What your comments show: the name you set, else your email's prefix.
  display_name?: string;
  display_name_set?: boolean;
};

export type Site = {
  base: string;
  prefix: string;
  docsUrl: string;
  mcpUrl: string;
};

export type ArtifactRow = {
  id: string;
  slug: string;
  url_key: string;
  title: string;
  description: string | null;
  gate_level: string;
  // "private": each viewer sees only their own comment threads.
  feedback_mode?: "shared" | "private";
  // "bar": controls in a bar above a framed page. "dock": one floating
  // control on the page itself.
  controls_mode?: "bar" | "dock";
  status: "active" | "suspended";
  org_suspended: boolean;
  path: string;
  url: string;
  preview_image_url: string;
  // total_views / unique_viewers count every recorded row. views_people and
  // unique_people are rows a person's browser wrote; views_agents are coding
  // agents plus automation (headless browsers, curl, link unfurlers). The
  // headline numbers use people only.
  total_views: number;
  unique_viewers: number;
  views_people: number;
  views_agents: number;
  unique_people: number;
  last_view_ts: number | null;
  share_links: number;
  comment_count: number;
  open_comments: number;
  file_count: number;
  total_size: number;
  completed_at: number | null;
  updated_at: number;
  allowlist_lines: string;
};

export type DailyRow = {
  artifact_id: string;
  day: string;
  n: number;
  people: number;
  agents: number;
};

// Who wrote a view row, decided from the User-Agent when it was recorded.
export type ViewKind = "human" | "agent" | "automation";
// How the viewer got in: an email gate, a share link, a public artifact's
// page, or the publisher's own signed-in session passing the gate.
export type ViewSource = "gate" | "link" | "public" | "session";

export type RecentView = {
  artifact_id: string;
  title: string | null;
  url_key: string | null;
  slug: string | null;
  email: string;
  // verified: proven by a one-time code or a WorkOS login. Otherwise the
  // plain email gate took the viewer's word (self-reported) or a share link
  // vouched for them (via_link).
  verified: boolean;
  via_link: boolean;
  kind: ViewKind;
  source: ViewSource | null;
  ts: number;
};

export type Overview = {
  me: Me;
  site: Site;
  totals: {
    views: number;
    viewers: number;
    views7d: number;
    views_people: number;
    views_agents: number;
    unique_people: number;
    views7d_people: number;
    feedback: number;
  };
  artifacts: ArtifactRow[];
  daily: DailyRow[];
  recent: RecentView[];
};

export type ShareLinkKind = "recipient" | "password" | "open";

export type ShareLink = {
  id: string;
  kind: ShareLinkKind;
  label: string | null;
  recipient_email: string | null;
  recipient_label: string | null;
  url: string;
  state: "active" | "expired" | "revoked" | "exhausted";
  expires_at: number | null;
  revoked_at: number | null;
  max_opens: number | null;
  open_count: number;
  last_opened_at: number | null;
  view_count: number;
  created_at: number;
};

// The creation response: the link plus, for password links, the passcode —
// shown exactly once.
export type CreatedShareLink = ShareLink & { passcode?: string; note: string };

export type Comment = {
  id: number;
  email: string;
  author_name?: string;
  body: string;
  created_at: number;
  resolved_at: number | null;
};

export type ArtifactDetail = { shares: ShareLink[]; comments: Comment[] };

// Everything the share sheet shows for one artifact: its stable link, who the
// gate lets in, and the direct links that pass the gate on their own.
export type ShareState = {
  artifact: {
    id: string;
    url_key: string;
    title: string;
    url: string;
    gate_level: string;
    status: "active" | "suspended";
    org_suspended: boolean;
    // An upstream backend needs a gate, so "anyone with the link" is off.
    has_upstream: boolean;
    allowlist: { emails: string[]; domains: string[] };
  };
  links: ShareLink[];
};

// One completed publish. `url` opens that version at its own `_v/` address;
// `current` marks the one the stable URL serves. `change_note` is the
// publishing agent's one line on what changed; `changes` counts files against
// the version before it (null for the first version).
export type ArtifactVersion = {
  id: string;
  created_at: number;
  completed_at: number | null;
  file_count: number;
  total_size: number;
  entrypoint: string;
  created_by: string | null;
  change_note: string | null;
  changes: { added: number; removed: number; changed: number } | null;
  current: boolean;
  url: string;
};

export type ArtifactVersions = {
  versions: ArtifactVersion[];
  current_version_id: string | null;
};

export type PromotedVersion = {
  ok: true;
  version_id: string;
  current_version_id: string | null;
  changed: boolean;
};

// Expired tokens stay listed for 30 days after expiry so "why is my agent
// getting 401s" has an answer; "expiring" means within the next 7 days.
export type AgentTokenStatus = "active" | "expiring" | "expired";

export type AgentToken = {
  id: string;
  label: string | null;
  source: string;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  status: AgentTokenStatus;
};

export type ConnectInfo = {
  site: Site;
  quick: { prompt: string; expiresAt: number } | null;
  tokens: AgentToken[];
  pending: { code: string; agentLabel: string | null } | null;
};

export type ApprovedConnect = { approved: true; label: string };

export type TeamMember = {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
};

export type TeamInvite = {
  id: string;
  email: string;
  role: string;
  state: string;
  expiresAt: string;
};

export type TeamInfo = {
  orgId: string;
  canManage: boolean;
  canEdit: boolean;
  error: string | null;
  members: TeamMember[];
  invitations: TeamInvite[];
};

export type MintedPrompt = { prompt: string; expiresAt: number; label: string };

export type WorkspaceEntry = {
  org_id: string;
  org_name: string;
  org_slug: string;
  role: string;
  active: boolean;
  switch_url: string | null;
};

export type WorkspaceContext = {
  active_org_id: string;
  workspaces: WorkspaceEntry[];
};

// Seven days of MCP activity for the signed-in workspace, grouped by calling
// harness, tool and error code. Super admins also see the unauthenticated
// bucket (org-less events), which is where expired tokens and OAuth loops
// show up.
export type EventClient = {
  client: string;
  version: string | null;
  calls: number;
  failures: number;
  avg_ms: number | null;
  last_seen: number;
  unauthenticated: number;
};

export type EventTool = {
  tool: string;
  action: string | null;
  calls: number;
  failures: number;
  avg_ms: number | null;
};

export type EventError = { error_code: string; n: number };

export type EventFailure = {
  ts: number;
  client: string | null;
  client_version: string | null;
  auth_kind: string | null;
  method: string;
  tool: string | null;
  action: string | null;
  status: number | null;
  error_code: string | null;
  duration_ms: number | null;
};

export type AgentEvents = {
  since: number;
  superAdmin: boolean;
  clients: EventClient[];
  tools: EventTool[];
  errors: EventError[];
  recentFailures: EventFailure[];
};

export function adminCsrfToken(cookieHeader = document.cookie): string {
  for (const part of cookieHeader.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name !== "__Host-au_admin_csrf") continue;
    try {
      return decodeURIComponent(value.join("="));
    } catch {
      return "";
    }
  }
  return "";
}

function adminHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init);
  headers.set("X-CSRF-Token", adminCsrfToken());
  return headers;
}

// A failed call, carrying the worker's own {error:{code,message}} so forms can
// say what was wrong ("recipient_email is not a valid address") instead of a
// bare status, plus the rest of the body for answers that explain themselves
// (the share sheet's "this artifact belongs to another workspace").
export class ApiError extends Error {
  status: number;
  code: string;
  body: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    body: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function apiError(res: Response, url: string): Promise<ApiError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON error body; the status is all there is
  }
  const detail = (body.error || {}) as { code?: string; message?: string };
  return new ApiError(
    res.status,
    detail.code || "request_failed",
    detail.message || `${url} failed: ${res.status}`,
    body,
  );
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: adminHeaders({ accept: "application/json" }),
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("signed out");
  }
  if (!res.ok) throw await apiError(res, url);
  return res.json() as Promise<T>;
}

// Existing worker write endpoints accept form posts and answer with a
// redirect on success or an {error:{code,message}} JSON body on failure.
export async function postForm(
  action: string,
  fields: Record<string, string>,
): Promise<void> {
  const res = await fetch(action, {
    method: "POST",
    headers: adminHeaders(),
    body: new URLSearchParams(fields),
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("signed out");
  }
  if (!res.ok && !res.redirected) {
    let message = `request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body.error?.message) message = body.error.message;
    } catch {
      // non-JSON error body; keep the generic message
    }
    throw new Error(message);
  }
}

export async function postJson<T>(
  url: string,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: adminHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("signed out");
  }
  if (!res.ok) throw await apiError(res, url);
  return res.json() as Promise<T>;
}

export type SuperArtifact = {
  id: string;
  slug: string;
  url_key: string;
  title: string;
  gate_level: string;
  status: "active" | "suspended";
  moderation_reason: string | null;
  moderated_by: string | null;
  moderated_at: number | null;
  org_suspended: boolean;
  org_moderation_reason: string | null;
  org_id: string;
  created_by: string;
  path: string;
  url: string;
  total_views: number;
  share_links: number;
  comment_count: number;
  file_count: number;
  total_size: number;
  completed_at: number | null;
  updated_at: number;
};

export type SuperEvent = {
  id: string;
  action: string;
  artifact_id: string;
  artifact_title: string | null;
  actor_user_id: string;
  from_org_id: string | null;
  to_org_id: string | null;
  to_user_id: string | null;
  created_at: number;
};

export type SuperModerationEvent = {
  id: string;
  actor_user_id: string;
  scope: "artifact" | "org";
  artifact_id: string | null;
  artifact_title: string | null;
  artifact_url_key: string | null;
  org_id: string | null;
  action: "suspend" | "restore";
  reason: string | null;
  created_at: number;
};

export type SuperWorkspace = {
  id: string;
  name: string | null;
  created_at: number | null;
  updated_at: number | null;
  member_count: number;
  member_ids: string[];
  artifacts: number;
  views: number;
  comments: number;
  publisher_count: number;
  tokens: number;
  active_tokens: number;
  suspended: boolean;
  suspension_reason: string | null;
  directory_status: "active" | "orphaned";
};

export type SuperUser = {
  id: string;
  email: string | null;
  name: string | null;
  email_verified: boolean | null;
  created_at: number | null;
  updated_at: number | null;
  last_sign_in_at: number | null;
  workspace_ids: string[];
  memberships: Array<{
    workspace_id: string;
    workspace_name: string | null;
    role: string | null;
  }>;
  artifacts: number;
  views: number;
  comments: number;
  tokens: number;
  active_tokens: number;
  directory_status: "active" | "orphaned";
};

export type SuperOverview = {
  me: { sub: string; email: string | null };
  site: Site;
  users: SuperUser[];
  workspaces: SuperWorkspace[];
  directoryError: string | null;
  artifacts: SuperArtifact[];
  daily: { day: string; n: number }[];
  events: SuperEvent[];
  moderationEvents: SuperModerationEvent[];
};

export const api = {
  overview: () => getJson<Overview>("/admin/api/overview"),
  superOverview: () => getJson<SuperOverview>("/admin/api/super"),
  artifactDetail: (id: string) =>
    getJson<ArtifactDetail>(
      `/admin/api/artifact-detail?id=${encodeURIComponent(id)}`,
    ),
  connect: (code = "") =>
    getJson<ConnectInfo>(
      `/admin/api/connect${code ? `?code=${encodeURIComponent(code)}` : ""}`,
    ),
  team: () => getJson<TeamInfo>("/admin/api/team"),
  events: () => getJson<AgentEvents>("/admin/api/events"),
  workspaceContext: () =>
    getJson<WorkspaceContext>("/admin/api/workspace-context"),
  setDisplayName: (displayName: string) =>
    postJson<{ me: { display_name: string; display_name_set: boolean } }>(
      "/admin/api/profile",
      { display_name: displayName },
    ),
  renameWorkspace: (name: string) =>
    postJson<{ org_id: string; org_name: string; org_slug: string }>(
      "/admin/api/workspace/rename",
      { name },
    ),
  createWorkspace: (name: string) =>
    postJson<{
      org_id: string;
      org_name: string;
      org_slug: string;
      switch_url: string;
    }>("/admin/api/workspace/create", { name }),
  // workspace: an org id the token is pinned to, or "all" for a user-scoped
  // token that names its workspace on every publish.
  mintPrompt: (label: string, expiresDays: string, workspace: string) =>
    postJson<MintedPrompt>("/admin/api/agent-prompt", {
      label,
      expires_days: expiresDays,
      workspace,
    }),
  approveConnect: (code: string, workspace: string) =>
    postJson<ApprovedConnect>("/admin/api/connect/approve", {
      code,
      workspace,
    }),
  createShareLink: (input: {
    artifact_key: string;
    kind: ShareLinkKind;
    label: string;
    recipient_email: string;
    recipient_label: string;
    passcode: string;
    expires_days: string;
    max_opens: string;
  }) => postJson<CreatedShareLink>("/admin/api/artifact/share-link", input),
  shareState: (artifactId: string) =>
    getJson<ShareState>(
      `/admin/api/artifact/share?id=${encodeURIComponent(artifactId)}`,
    ),
  // Any combination of a gate level, entries to add and entries to remove;
  // `add` takes addresses and domains as typed (commas, spaces or lines).
  updateAccess: (input: {
    artifact_key: string;
    gate_level?: string;
    add?: string;
    remove?: string[];
  }) => postJson<ShareState>("/admin/api/artifact/access", input),
  revokeShareLink: (artifactKey: string, id: string) =>
    postJson<ShareState>("/admin/api/artifact/share-link/revoke", {
      artifact_key: artifactKey,
      id,
    }),
  artifactVersions: (artifactKey: string) =>
    getJson<ArtifactVersions>(
      `/admin/api/artifact/versions?artifact_key=${encodeURIComponent(artifactKey)}`,
    ),
  // Rolling back is promoting an older version.
  promoteVersion: (artifactKey: string, versionId: string) =>
    postJson<PromotedVersion>("/admin/api/artifact/promote", {
      artifact_key: artifactKey,
      version_id: versionId,
    }),
};
