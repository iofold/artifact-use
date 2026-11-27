#!/usr/bin/env node
import { createHash } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  api,
  mimeFor,
  type PublishStart,
  publishFolder,
  resolveConfig,
  uploadFiles,
  validatePath,
  withAnnotations,
} from "artifact-use-core";
import {
  artifactCommentsTool,
  artifactManageTool,
  artifactPublishLocalTool,
  artifactUploadSessionTool,
} from "artifact-use-core/schemas";

const baseConf = resolveConfig();

// Per-call workspace overrides the process-level pin (env or
// .artifact-use.json); the header rides on every request either way.
function confFor(
  args: Record<string, unknown>,
): ReturnType<typeof resolveConfig> {
  const workspace = String(args.workspace || "").trim();
  delete args.workspace;
  return workspace ? { ...baseConf, workspace } : baseConf;
}

const server = new Server(
  { name: "artifact-use", version: "0.2.1" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    artifactPublishLocalTool,
    artifactUploadSessionTool,
    artifactManageTool,
    artifactCommentsTool,
  ].map(withAnnotations),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments || {}) as Record<string, unknown>;
  const conf = confFor(args);
  let result: unknown;
  if (name === "artifact_publish") {
    if (args.dir)
      result = await publishFolder(conf, args, Boolean(args.dry_run));
    else if (Array.isArray(args.files)) result = await publishFiles(conf, args);
    else if (typeof args.html === "string" && args.html.trim())
      result = await api(conf, "POST", "/api/v1/publish/html", args);
    else throw new Error("artifact_publish requires dir, html, or files");
  } else if (name === "artifact_manage") {
    result = await manageArtifact(conf, args);
  } else if (name === "artifact_comments") {
    result = await commentOnArtifact(conf, args);
  } else if (name === "artifact_upload_session") {
    result = await api(conf, "POST", "/api/v1/publish/upload-session", args);
  } else {
    throw new Error(`unknown tool: ${name}`);
  }
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

await server.connect(new StdioServerTransport());

async function manageArtifact(
  conf: ReturnType<typeof resolveConfig>,
  args: Record<string, unknown>,
): Promise<unknown> {
  const action = String(args.action || "");
  if (action === "list") return api(conf, "GET", "/api/v1/artifacts");
  if (action === "workspaces") return api(conf, "GET", "/api/v1/workspaces");
  const artifact = String(args.artifact || "");
  if (!artifact)
    throw new Error(`artifact_manage ${action || "action"} requires artifact`);
  const artifactRef = encodeURIComponent(artifact);
  if (action === "stats")
    return api(conf, "GET", `/api/v1/artifacts/${artifactRef}/stats`);
  if (action === "set_access")
    return api(conf, "PATCH", `/api/v1/artifacts/${artifactRef}`, {
      gate_level: args.gate_level,
      allowlist: args.allowlist,
      feedback: args.feedback,
      controls: args.controls,
    });
  if (action === "set_preview")
    return api(conf, "PATCH", `/api/v1/artifacts/${artifactRef}`, {
      title: args.title,
      description: args.description,
    });
  if (action === "set_upstream") {
    const baseUrl = String(args.upstream_url || "").trim();
    const secret = String(args.upstream_secret || "").trim();
    return api(conf, "PATCH", `/api/v1/artifacts/${artifactRef}`, {
      upstream: baseUrl ? { base_url: baseUrl, secret: secret || null } : null,
    });
  }
  if (action === "share_link")
    return api(
      conf,
      "POST",
      `/api/v1/artifacts/${artifactRef}/share-links`,
      args,
    );
  if (action === "share_links")
    return api(conf, "GET", `/api/v1/artifacts/${artifactRef}/share-links`);
  if (action === "revoke_link") {
    const linkId = String(args.link_id || "").trim();
    if (!linkId)
      throw new Error("artifact_manage revoke_link requires link_id");
    return api(
      conf,
      "DELETE",
      `/api/v1/artifacts/${artifactRef}/share-links/${encodeURIComponent(linkId)}`,
    );
  }
  if (action === "versions")
    return api(conf, "GET", `/api/v1/artifacts/${artifactRef}/versions`);
  if (action === "promote") {
    const versionId = String(args.version_id || "").trim();
    if (!versionId)
      throw new Error(
        "artifact_manage promote requires version_id (from versions)",
      );
    return api(
      conf,
      "POST",
      `/api/v1/artifacts/${artifactRef}/versions/${encodeURIComponent(versionId)}/promote`,
      {},
    );
  }
  if (action === "diff") {
    // Default: what the last publish changed.
    const from = String(args.from_version || "").trim() || "previous";
    const to = String(args.to_version || "").trim() || "current";
    return api(
      conf,
      "GET",
      `/api/v1/artifacts/${artifactRef}/versions/${encodeURIComponent(from)}/diff/${encodeURIComponent(to)}`,
    );
  }
  // Same guard as the hosted server: deletion is permanent, so it needs an
  // explicit confirm from the agent.
  if (action === "delete") {
    if (args.confirm !== true)
      throw new Error(
        "artifact_manage delete permanently removes the artifact with every version, file, share link, comment, and view record; pass confirm: true to proceed",
      );
    return api(conf, "DELETE", `/api/v1/artifacts/${artifactRef}`);
  }
  if (action === "move") {
    const target = String(args.to_workspace || "").trim();
    if (!target)
      throw new Error(
        "artifact_manage move requires to_workspace (org id or slug)",
      );
    return api(conf, "POST", `/api/v1/artifacts/${artifactRef}/move`, {
      workspace: target,
    });
  }
  throw new Error(`unknown artifact_manage action: ${action}`);
}

async function commentOnArtifact(
  conf: ReturnType<typeof resolveConfig>,
  args: Record<string, unknown>,
): Promise<unknown> {
  const action = String(args.action || "");
  if (action === "subscribe")
    return api(conf, "POST", "/api/v1/webhooks", {
      url: args.url,
      events: args.events,
      artifact: args.artifact || undefined,
      secret: args.secret,
    });
  if (action === "unsubscribe") {
    const id = String(args.webhook_id || "").trim();
    if (!id)
      throw new Error("artifact_comments unsubscribe requires webhook_id");
    return api(conf, "DELETE", `/api/v1/webhooks/${encodeURIComponent(id)}`);
  }
  if (action === "webhooks") return api(conf, "GET", "/api/v1/webhooks");
  const artifact = String(args.artifact || "");
  if (!artifact) throw new Error("artifact_comments requires artifact");
  const path = `/api/v1/artifacts/${encodeURIComponent(artifact)}/comments`;
  if (action === "list") {
    const q = new URLSearchParams();
    for (const key of [
      "status",
      "since",
      "page_path",
      "limit",
      "wait",
    ] as const) {
      if (args[key] !== undefined && args[key] !== null && args[key] !== "")
        q.set(key, String(args[key]));
    }
    return api(conf, "GET", q.size ? `${path}?${q}` : path);
  }
  if (action === "post")
    return api(conf, "POST", path, {
      body: args.body,
      parent_id: args.parent_id,
      page_path: args.page_path,
    });
  if (action === "resolve" || action === "reopen")
    return api(conf, "PATCH", path, {
      id: args.comment_id,
      resolved: action === "resolve",
    });
  throw new Error(`unknown artifact_comments action: ${action}`);
}

async function publishFiles(
  conf: ReturnType<typeof resolveConfig>,
  args: Record<string, unknown>,
): Promise<unknown> {
  const files = Array.isArray(args.files)
    ? (args.files as Array<Record<string, unknown>>)
    : [];
  if (!files.length) throw new Error("files array is required");
  const normalized = files.map((file) => {
    const path = String(file.path || "");
    validatePath(path);
    const bytes = file.content_base64
      ? Buffer.from(String(file.content_base64), "base64")
      : Buffer.from(String(file.content || ""), "utf8");
    return {
      path,
      bytes,
      content_type: String(file.content_type || mimeFor(path)),
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
  const entrypoint = String(args.entrypoint || "index.html");
  if (!normalized.some((file) => file.path === entrypoint))
    throw new Error(`entrypoint not found: ${entrypoint}`);
  const start = (await api(conf, "POST", "/api/v1/publish/start", {
    artifact: args.artifact,
    title: args.title,
    description: args.description,
    ...(args.gate_level ? { gate_level: args.gate_level } : {}),
    ...(args.controls ? { controls: args.controls } : {}),
    ...(args.base_version_id ? { base_version_id: args.base_version_id } : {}),
    ...(args.change_note ? { change_note: args.change_note } : {}),
    entrypoint,
  })) as PublishStart;
  const total = normalized.reduce((sum, file) => sum + file.size, 0);
  if (
    normalized.length > start.limits.file_count ||
    total > start.limits.package_bytes
  )
    throw new Error("files exceed service limits");
  await uploadFiles(
    conf,
    start.version.id,
    start.limits.file_bytes,
    normalized.map((file) => ({
      path: file.path,
      content_type: file.content_type,
      size: file.size,
      sha256: file.sha256,
      readBytes: async () => file.bytes,
    })),
  );
  return api(conf, "POST", `/api/v1/publish/${start.version.id}/complete`, {
    entrypoint,
    files: normalized.map(({ bytes: _bytes, ...file }) => file),
  });
}
