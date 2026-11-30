import type { Env } from "./types";
import { artifactPathPrefix, siteBaseUrl } from "./util";
// Generated from docs/agent-guide.md by scripts/build-llms.mjs (wrangler
// [build], `npm run build`, `npm run typecheck`). Edit the markdown, not this.
import {
  AGENT_GUIDE_FULL,
  AGENT_GUIDE_SHORT,
  BASE_TOKEN,
  PREFIX_TOKEN,
} from "./llms.generated";

// Short index: the blocks of the guide marked for /llms.txt (what the service
// is, one setup path per harness, the tools, and how to read a gated
// artifact), framed with a title and the pointer to the full guide.
export function llmsTxt(env: Env): Response {
  const base = siteBaseUrl(env);
  return text(
    `# Artifact Use\n\n${render(AGENT_GUIDE_SHORT, env)}\nFull guide: ${base}/llms-full.txt\n`,
  );
}

export function llmsFullTxt(env: Env): Response {
  return text(render(AGENT_GUIDE_FULL, env));
}

// The guide is authored against the hosted deployment; substitute this
// deployment's base URL and artifact path prefix.
function render(template: string, env: Env): string {
  return template
    .split(BASE_TOKEN)
    .join(siteBaseUrl(env))
    .split(PREFIX_TOKEN)
    .join(artifactPathPrefix(env));
}

// Three lines to paste into an agent: where to read, what the token is for,
// the token. Everything else (which path fits which harness, what to do when
// the token expires, where not to put it) is in /llms.txt, which line one
// sends the agent to.
export function agentSetupPrompt(
  env: Env,
  token: string,
  expiresAt: number,
): string {
  const base = siteBaseUrl(env);
  const expires = new Date(expiresAt * 1000).toISOString().slice(0, 10);
  return [
    `Connect this agent to Artifact Use: read ${base}/llms.txt, identify the current harness and follow exactly one matching setup path.`,
    `Creator token (publish and manage, expires ${expires}), for the paths that need a bearer token:`,
    token,
  ].join("\n");
}

function text(body: string): Response {
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}
