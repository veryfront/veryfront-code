import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import {
  authenticateControlPlaneProjectMetadataRequest,
  ControlPlaneRequestError,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
  InternalAgentRequestBodyTooLargeError,
  readInternalAgentRequestBody,
} from "#veryfront/internal-agents/request-body.ts";
import { isAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import {
  DIRECT_TOOL_RUN_PATH,
  isDirectToolDeadlineExpired,
} from "#veryfront/server/runtime-handler/timeout-manager.ts";
import {
  describeWorkerToolRefusal,
  getWorkerToolInputCheck,
  toolTestContext,
} from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import {
  assertModulesDescribed,
  checkToolInputInWorker,
  discoverProjectAgents,
} from "./api/project-agents.ts";
import { ensureProjectDiscovery } from "./api/project-discovery.ts";
import {
  toolTestAdmissionError,
  toolTestDeclarationError,
  toolTestOperationsSchema,
} from "./tool-test-operations.ts";
import { missingToolEnvironmentVariable } from "./tool-environment.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import { executeProjectTool, isToolVisibleTo } from "#veryfront/tool/executor.ts";
import { isToolResultErrorOutput, readToolResultOwnDataProperty } from "#veryfront/tool/result.ts";
import { compileJsonSchemaValidator } from "#veryfront/schemas/json-schema.ts";
import {
  isCallableContractSchema,
  snapshotJsonSchemaObject,
} from "#veryfront/schemas/schema-input.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  checkRunOutputBytes,
  measureSerializedRunOutputBytes,
  serializeRunOutput,
} from "#veryfront/task/run-output-limit.ts";
import { PRIORITY_MEDIUM_API } from "#veryfront/utils/constants/index.ts";

const requestSchema = defineSchema((v) =>
  v.object({
    toolId: v.string().min(1),
    arguments: v.record(v.string(), v.unknown()),
    userId: v.string().min(1),
    delegatedIntegrationTools: toolTestOperationsSchema().optional(),
  })
);

async function validateToolArguments(selected: Tool, args: Record<string, unknown>): Promise<void> {
  // Contract schemas are parsed by execute(), once, including any transforms.
  if (isCallableContractSchema(selected.inputSchema)) return;
  const schema = snapshotJsonSchemaObject(selected.inputSchema);
  if (!schema) throw new TypeError("Invalid tool input schema");
  const validation = await compileJsonSchemaValidator(schema)(args);
  if (!validation.success) throw new TypeError("Invalid tool arguments");
}

function formatToolOutput(output: unknown): Record<string, unknown> {
  const isError = isToolResultErrorOutput(output) ||
    readToolResultOwnDataProperty(output, "status") === "not_approved";
  const result = output !== null && typeof output === "object" && !Array.isArray(output)
    ? output as Record<string, unknown>
    : undefined;
  if (result && Array.isArray(result.content)) return { ...result, isError };
  return {
    content: [{ type: "text", text: serializeRunOutput(output) ?? "null" }],
    ...(result ? { structuredContent: result } : {}),
    isError,
  };
}

export class ProjectToolRunHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "ProjectToolRunHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [{ pattern: DIRECT_TOOL_RUN_PATH, exact: true, method: "POST" }],
  };

  constructor(
    private readonly deps: {
      ensureProjectDiscovery: typeof ensureProjectDiscovery;
    } = { ensureProjectDiscovery },
  ) {
    super();
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) return this.continue();
    return this.withProxyContext(ctx, async () => {
      const builder = this.createResponseBuilder(ctx).withCORS(req, ctx.securityConfig?.cors)
        .withSecurity(ctx.securityConfig ?? undefined, req);
      try {
        const rawBody = await readInternalAgentRequestBody(
          req,
          INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
        );
        await authenticateControlPlaneProjectMetadataRequest(req, ctx, rawBody);
        const payload = requestSchema().parse(JSON.parse(rawBody));
        const signal = req.signal;
        const stopped = () => isAbortSignalAborted(signal) || isDirectToolDeadlineExpired();
        const failed = () =>
          this.respond(
            builder.json({
              content: [{ type: "text", text: "Tool execution failed or was refused" }],
              isError: true,
            }, 200),
          );
        if (stopped()) return failed();
        if (toolTestAdmissionError(ctx, payload.delegatedIntegrationTools, payload.userId)) {
          return failed();
        }
        const discovery = await discoverProjectAgents(
          ctx,
          (context) => this.deps.ensureProjectDiscovery(context),
        );
        if (stopped()) return failed();
        const selected = discovery.tools.get(payload.toolId);
        if (!selected) assertModulesDescribed(discovery, ["tool"]);
        if (!selected || !isToolVisibleTo(selected)) {
          return this.respond(builder.json({ error: "Tool not found" }, 404));
        }
        if (toolTestDeclarationError(selected, payload.delegatedIntegrationTools)) return failed();
        const checkInWorker = getWorkerToolInputCheck(selected);
        if (checkInWorker) {
          const valid = await checkToolInputInWorker(checkInWorker, payload.arguments, signal)
            .catch((error) => {
              if (stopped()) return false;
              throw error;
            });
          if (!valid) return failed();
        }
        try {
          const sendResult = (result: Record<string, unknown>) => {
            // Count the entire response, including structuredContent. Send the measured
            // bytes so a second call to a project's toJSON cannot change the result.
            const json = serializeRunOutput(result);
            if (json === undefined) throw new TypeError("Invalid tool result");
            const tooLarge = checkRunOutputBytes(measureSerializedRunOutputBytes(json));
            if (tooLarge) {
              return this.respond(builder.json({
                content: [{ type: "text", text: tooLarge.message }],
                isError: true,
              }, 200));
            }
            return this.respond(
              builder.withContentType("application/json; charset=utf-8", json, 200),
            );
          };
          if (!checkInWorker) await validateToolArguments(selected, payload.arguments);
          const refusal = describeWorkerToolRefusal(selected);
          if (refusal) {
            return sendResult({ content: [{ type: "text", text: refusal }], isError: true });
          }
          const missing = missingToolEnvironmentVariable(selected, ctx.environmentName);
          if (missing) {
            return sendResult({
              content: [{ type: "text", text: missing }],
              isError: true,
            });
          }
          if (stopped()) return failed();
          // No approval channel is granted to a one-shot call. The tool's own gate refuses it.
          const output = await executeProjectTool(selected, payload.arguments, {
            ...toolTestContext,
            projectId: ctx.projectId,
            projectSlug: ctx.projectSlug,
            userId: payload.userId,
            branch: ctx.requestContext?.branch,
            ...signalFields(signal),
          });
          if (stopped()) return failed();
          return sendResult(formatToolOutput(output));
        } catch {
          return failed();
        }
      } catch (error) {
        if (
          error instanceof ControlPlaneRequestError ||
          error instanceof InternalAgentRequestBodyTooLargeError
        ) {
          return this.respond(builder.json({ error: error.message }, error.status));
        }
        if (error instanceof SyntaxError || (error instanceof Error && "issues" in error)) {
          return this.respond(builder.json({ error: "Invalid tool run request" }, 400));
        }
        throw error;
      }
    });
  }
}
