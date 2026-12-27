import {
  getRuntimeAgentPublicMetadata,
  type RuntimeAgentDiscoveryDeps,
} from "#veryfront/channels/control-plane.ts";
import { defaultChannelInvokeDeps } from "#veryfront/channels/invoke.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import { PRIORITY_MEDIUM_API } from "#veryfront/utils/constants/index.ts";
import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { buildProjectExecutionUnavailableResponse } from "../utils/project-execution-unavailable.ts";
import {
  assertModulesDescribed,
  discoverProjectAgents,
  readProjectExecutionUnavailable,
} from "./api/project-agents.ts";

const PUBLIC_AGENT_METADATA_PATH = /^\/api\/agents\/([^/]+)$/;

function getAgentIdFromPath(pathname: string): string | null {
  const match = PUBLIC_AGENT_METADATA_PATH.exec(pathname);
  if (!match?.[1]) return null;

  try {
    const agentId = decodeURIComponent(match[1]).trim();
    return agentId.length > 0 ? agentId : null;
  } catch {
    return null;
  }
}

export class PublicAgentMetadataHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "PublicAgentMetadataHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [
      { pattern: PUBLIC_AGENT_METADATA_PATH, method: "GET" },
    ],
  };

  constructor(private readonly deps: RuntimeAgentDiscoveryDeps = defaultChannelInvokeDeps) {
    super();
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) {
      return this.continue();
    }

    const builder = this.createResponseBuilder(ctx)
      .withCORS(req, ctx.securityConfig?.cors)
      .withSecurity(ctx.securityConfig ?? undefined, req);

    // Validate input before the runtime gate: a malformed id needs neither
    // discovery nor project-code execution, so it keeps its 400 contract on
    // every topology instead of turning into a retryable 503.
    const { pathname } = new URL(req.url);
    const agentId = getAgentIdFromPath(pathname);
    if (!agentId) {
      return this.respond(builder.json({ error: "Invalid agent id" }, 400));
    }

    if (resolveProjectExecution(ctx, "agent") === "refuse") {
      return this.respond(
        buildProjectExecutionUnavailableResponse(this.helpers, req, ctx, {
          detail:
            "Shared runtimes require a dedicated isolated project runtime for agent discovery",
          instance: pathname,
        }),
      );
    }

    return this.withProxyContext(ctx, async () => {
      let agent: ReturnType<RuntimeAgentDiscoveryDeps["getAgent"]>;
      try {
        const discovery = await discoverProjectAgents(
          ctx,
          (context) => this.deps.ensureProjectDiscovery(context),
        );
        agent = this.deps.getAgent(agentId);
        assertModulesDescribed(discovery, agent ? ["prompt"] : ["agent"]);
      } catch (error) {
        const detail = readProjectExecutionUnavailable(error);
        if (detail === undefined) throw error;
        return this.respond(
          buildProjectExecutionUnavailableResponse(this.helpers, req, ctx, {
            detail,
            instance: pathname,
          }),
        );
      }
      if (!agent) {
        return this.respond(builder.json({ error: "Agent not found" }, 404));
      }

      return this.respond(
        builder.json({ agent: await getRuntimeAgentPublicMetadata(agentId, agent) }, 200),
      );
    });
  }
}
