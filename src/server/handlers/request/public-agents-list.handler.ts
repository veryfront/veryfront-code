import {
  getRuntimeAgentPublicMetadata,
  type RuntimeAgentDiscoveryDeps,
  type RuntimeAgentPublicMetadata,
} from "#veryfront/channels/control-plane.ts";
import { defaultChannelInvokeDeps } from "#veryfront/channels/invoke.ts";
import { isAppAgent } from "#veryfront/agent/ag-ui/app-agent.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import { PRIORITY_MEDIUM_API } from "#veryfront/utils/constants/index.ts";
import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { buildProjectExecutionUnavailableResponse } from "../utils/project-execution-unavailable.ts";
import {
  assertAgentsListable,
  discoverProjectAgents,
  readProjectExecutionUnavailable,
} from "./api/project-agents.ts";

const PUBLIC_AGENTS_LIST_PATH = "/api/agents";

/**
 * Browser-facing `GET /api/agents` — returns the same browser-safe metadata as
 * {@link PublicAgentMetadataHandler}, but for every discovered agent, sorted by
 * name, leaving out sub-agents marked `listed: false`. Backs the
 * {@link useAgents} React hook. Unlike the control-plane list
 * endpoint this is unsigned and public, so it exposes only the narrowed public
 * metadata (id / name / description / avatar_url / suggestions) — never model,
 * version, or resolved skills.
 */
export class PublicAgentsListHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "PublicAgentsListHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [
      { pattern: PUBLIC_AGENTS_LIST_PATH, exact: true, method: "GET" },
    ],
  };

  constructor(private readonly deps: RuntimeAgentDiscoveryDeps = defaultChannelInvokeDeps) {
    super();
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) {
      return this.continue();
    }

    if (resolveProjectExecution(ctx, "agent") === "refuse") {
      return this.respond(
        buildProjectExecutionUnavailableResponse(this.helpers, req, ctx, {
          detail:
            "Shared runtimes require a dedicated isolated project runtime for agent discovery",
          instance: PUBLIC_AGENTS_LIST_PATH,
        }),
      );
    }

    return this.withProxyContext(ctx, async () => {
      const builder = this.createResponseBuilder(ctx)
        .withCORS(req, ctx.securityConfig?.cors)
        .withSecurity(ctx.securityConfig ?? undefined, req);

      try {
        assertAgentsListable(
          await discoverProjectAgents(ctx, (context) => this.deps.ensureProjectDiscovery(context)),
        );
      } catch (error) {
        const detail = readProjectExecutionUnavailable(error);
        if (detail === undefined) throw error;
        return this.respond(
          buildProjectExecutionUnavailableResponse(this.helpers, req, ctx, {
            detail,
            instance: PUBLIC_AGENTS_LIST_PATH,
          }),
        );
      }

      const agents: RuntimeAgentPublicMetadata[] = (await Promise.all(
        this.deps.getAllAgentIds()
          .map((id) => ({ id, agent: this.deps.getAgent(id) }))
          // A sub-agent (`listed: false`) is not picked directly; it stays callable as a delegate.
          // The same rule decides which agent a route that names none resolves.
          .filter((entry): entry is { id: string; agent: NonNullable<typeof entry.agent> } =>
            isAppAgent(entry.agent)
          )
          .map(({ id, agent }) => getRuntimeAgentPublicMetadata(id, agent)),
      ))
        .sort((left, right) => left.name.localeCompare(right.name));

      return this.respond(builder.json({ agents }, 200));
    });
  }
}
