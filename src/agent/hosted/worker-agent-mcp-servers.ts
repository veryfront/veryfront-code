/**
 * The `mcpServers` setting of an agent whose code runs in a project worker.
 *
 * The worker names the servers and runs the functions that give a URL or a
 * credential. The server checks every value and connects with the same
 * transport, limits and tool policy as for any other agent.
 *
 * @module agent/hosted/worker-agent-mcp-servers
 */

import { isDeepStrictEqual } from "node:util";
import type {
  AgentHttpMcpServerConfig,
  AgentMcpServerAuth,
  AgentMcpServerConfig,
} from "#veryfront/agent/types.ts";
import { getMcpAskScope, type McpAskScope } from "#veryfront/agent/runtime/mcp-ask-scope.ts";
import { limitWorkerMcpListing } from "#veryfront/agent/runtime/listing-limits.ts";
import { INVALID_ARGUMENT, isVeryfrontError, TIMEOUT_ERROR } from "#veryfront/errors";
import { SERVICE_OVERLOADED } from "#veryfront/errors/error-registry/server.ts";
import type { InferSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { getRuntimeAgentMcpToolApprovalPolicySchema } from "#veryfront/agent/runtime/agent-definition.ts";
import { VERYFRONT_API_MCP_SOURCE_ID } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import type { HookOptions } from "./worker-agent-hooks.ts";
import {
  describeWorkerMcpField,
  getWorkerMcpAnswerSchema,
  getWorkerMcpAnswersSchema,
  getWorkerToolNamesSchema,
  MCP_FUNCTION_TIMEOUT_MS,
  type WorkerAgentToolContext,
  type WorkerMcpAnswer,
  type WorkerMcpCall,
  type WorkerMcpField,
} from "./worker-agent-work-protocol.ts";

/** Servers one agent in a project worker may name. */
export const MAX_WORKER_MCP_SERVERS = 32;
const MAX_MCP_HEADERS = 64;
const MAX_MCP_VALUE_LENGTH = 16_384;

const getToolPolicySchema = defineSchema((v) =>
  v.object({
    allow: getWorkerToolNamesSchema().optional(),
    deny: getWorkerToolNamesSchema().optional(),
    approval: v.union([
      v.literal("never"),
      v.literal("always"),
      v.object({ tools: getWorkerToolNamesSchema() }).strict(),
    ]).optional(),
    approvalPolicy: getRuntimeAgentMcpToolApprovalPolicySchema().optional(),
  }).strict()
);

/** Whether a request can carry the headers. The error for one that cannot would quote its value. */
function areSendable(headers: HeadersInit): boolean {
  try {
    new Request("https://server.invalid", { headers });
    return true;
  } catch {
    return false;
  }
}

const getHeadersSchema = defineSchema((v) => {
  const text = () => v.string().max(MAX_MCP_VALUE_LENGTH);
  return v.union([
    v.array(v.array(text()).min(2).max(2)).min(1).max(MAX_MCP_HEADERS),
    v.record(v.string().max(1024), text()).refine(
      (headers) => {
        const count = Object.keys(headers).length;
        return count > 0 && count <= MAX_MCP_HEADERS;
      },
      { message: "Invalid number of headers" },
    ),
  ]);
});
const getSendableHeadersSchema = defineSchema(() =>
  getHeadersSchema().refine((value) => areSendable(value as HeadersInit), {
    message: "Invalid headers",
  })
);

const getUrlSchema = defineSchema((v) => v.string().max(MAX_MCP_VALUE_LENGTH));
const getTokenSchema = defineSchema((v) => v.string().max(MAX_MCP_VALUE_LENGTH).regex(/\S/));
const getSendableTokenSchema = defineSchema(() =>
  getTokenSchema().refine((token) => areSendable({ Authorization: `Bearer ${token}` }), {
    message: "Invalid token",
  })
);

/** Stands for a function of the project, which `resolve-mcp-values` calls. */
const getFunctionSchema = defineSchema((v) => v.object({ function: v.literal(true) }).strict());

/** The servers an agent may name: plain data, with functions for URLs and credentials. */
export const getWorkerAgentMcpServersSchema = defineSchema((v) => {
  const id = () => v.string().min(1).max(256);
  const orFunction = <T>(value: Schema<T>) => v.union([value, getFunctionSchema()]);
  const toolPolicy = getToolPolicySchema().optional();
  return v.array(v.union([
    v.object({
      id: id(),
      kind: v.literal("http").optional(),
      transport: v.object({ type: v.literal("http"), url: orFunction(getUrlSchema()) }).strict(),
      auth: v.union([
        v.object({ type: v.literal("bearer"), token: orFunction(getTokenSchema()) }).strict(),
        v.object({ type: v.literal("headers"), headers: orFunction(getHeadersSchema()) }).strict(),
      ]).optional(),
      toolPolicy,
    }).strict(),
    v.object({
      kind: v.literal("veryfront-api"),
      // The run provides this server under its own id only.
      id: v.literal(VERYFRONT_API_MCP_SOURCE_ID).optional(),
      toolPolicy,
    }).strict(),
    v.object({
      kind: v.literal("veryfront-studio"),
      required: v.boolean().optional(),
      id: id().optional(),
      toolPolicy,
    }).strict(),
  ])).max(MAX_WORKER_MCP_SERVERS);
});
export type DescribedServers = InferSchema<ReturnType<typeof getWorkerAgentMcpServersSchema>>;
type DescribedServer = Extract<DescribedServers[number], { transport: unknown }>;
type ValueOf<T> = Exclude<T, { function: true }>;

interface Asked {
  sent: WorkerAgentToolContext | undefined;
  /** The answers nobody took yet. */
  left: Set<string>;
  answers: Promise<Map<string, WorkerMcpAnswer>>;
}

const keyOf = ({ server, field }: WorkerMcpCall) => `${server} ${field}`;

/** Why a function gave nothing. It names no value and no error of the project. */
const FAILURES = {
  missing: "is not there when it is called",
  failed: "failed. Its error is not shown, because it can contain a credential",
  timeout: `gave no value in ${MCP_FUNCTION_TIMEOUT_MS / 1000} seconds`,
};

/** Every function of the servers, in order. */
function listCalls(described: DescribedServers): WorkerMcpCall[] {
  return described.flatMap((server, index) => {
    if (!("transport" in server)) return [];
    const { id, transport, auth } = server;
    const fields: [WorkerMcpField, unknown][] = [
      ["transport.url", transport.url],
      ["auth.token", auth?.type === "bearer" ? auth.token : undefined],
      ["auth.headers", auth?.type === "headers" ? auth.headers : undefined],
    ];
    return fields.flatMap(([field, value]) =>
      getFunctionSchema().safeParse(value).success ? [{ server: index, serverId: id, field }] : []
    );
  });
}

/**
 * Asks the functions of an agent's servers. A listing asks all of them in one request to the
 * worker, and a call of a tool asks those of its server. Each answer serves one request only.
 */
function createAsker(
  calls: readonly WorkerMcpCall[],
  { exportName, run, toContext, createHostServices }: HookOptions,
) {
  const agent = {};
  const start = (
    wanted: readonly WorkerMcpCall[],
    sent: WorkerAgentToolContext | undefined,
    context: ToolExecutionContext | undefined,
    scope: McpAskScope | undefined,
  ): Asked => {
    const ask = async () => {
      const timeoutMs = scope?.timeLeftMs;
      if (timeoutMs !== undefined && timeoutMs <= 0) {
        throw TIMEOUT_ERROR.create({ detail: "No time is left for the functions of MCP servers" });
      }
      const started = performance.now();
      let received: unknown;
      try {
        received = await run(
          { op: "resolve-mcp-values", exportName, calls: [...wanted], context: sent },
          { signal: readSignal(context), hostServices: createHostServices(context), timeoutMs },
        );
      } finally {
        if (scope) scope.timeLeftMs -= performance.now() - started;
      }
      const output = getWorkerMcpAnswersSchema().safeParse(received);
      const answers = output.success ? output.data.answers : [];
      // A number of answers that does not fit says nothing about which is which.
      return new Map(
        answers.length === wanted.length
          ? wanted.flatMap((call, index) => {
            const answer = getWorkerMcpAnswerSchema().safeParse(answers[index]);
            return answer.success ? [[keyOf(call), answer.data] as const] : [];
          })
          : [],
      );
    };
    return { sent, left: new Set(wanted.map(keyOf)), answers: ask() };
  };
  return async (
    call: WorkerMcpCall,
    context: ToolExecutionContext | undefined,
  ): Promise<WorkerMcpAnswer | undefined> => {
    const key = keyOf(call);
    const scope = getMcpAskScope();
    const sent = context && toContext(context);
    let asked = scope?.asked.get(agent) as Asked | undefined;
    if (!asked?.left.has(key) || !isDeepStrictEqual(asked.sent, sent)) {
      let wanted = [call];
      if (scope) wanted = calls.filter(({ server }) => scope.listsAll || server === call.server);
      asked = start(wanted, sent, context, scope);
      scope?.asked.set(agent, asked);
    }
    asked.left.delete(key);
    let answers: Map<string, WorkerMcpAnswer>;
    try {
      answers = await asked.answers;
    } catch (error) {
      readSignal(context)?.throwIfAborted();
      const name = describeWorkerMcpField(call.field, call.serverId);
      if (isVeryfrontError(error) && error.slug === SERVICE_OVERLOADED.slug) {
        throw SERVICE_OVERLOADED.create({
          detail: `${name} was not called, because the project's workers are overloaded`,
        });
      }
      // Loading the module can fail too, with an error that contains a credential.
      throw INVALID_ARGUMENT.create({
        detail: `${name} gave no answer. The worker's error is not shown, because it can ` +
          "contain a credential",
      });
    }
    const answer = answers.get(key);
    answers.delete(key);
    return answer;
  };
}

/** The servers of an agent, with functions that ask the project worker for the values it computes. */
export function createWorkerMcpServers(
  described: DescribedServers,
  options: HookOptions,
): AgentMcpServerConfig[] {
  const ask = createAsker(listCalls(described), options);
  /** `value`, or a function that gives a value a fixed setting could have too. */
  const resolvable = <T>(
    { id }: DescribedServer,
    server: number,
    field: WorkerMcpField,
    value: T,
    schema: Schema<ValueOf<T>>,
  ): ValueOf<T> | ((context?: ToolExecutionContext) => Promise<ValueOf<T>>) => {
    if (!getFunctionSchema().safeParse(value).success) {
      if (field === "transport.url" || schema.safeParse(value).success) return value as ValueOf<T>;
      // Only this server is unavailable. The error of the request would repeat the value.
      return () =>
        Promise.reject(INVALID_ARGUMENT.create({
          detail: `The ${field} of MCP server "${id}" cannot be sent in a header`,
        }));
    }
    return async (context) => {
      const answer = await ask({ server, serverId: id, field }, context);
      if (answer && "failure" in answer) {
        throw INVALID_ARGUMENT.create({
          detail: `${describeWorkerMcpField(field, id)} ${FAILURES[answer.failure]}`,
        });
      }
      const checked = answer && schema.safeParse(answer.value);
      if (checked?.success) return checked.data;
      // The value may hold a credential, so the error does not repeat it.
      throw INVALID_ARGUMENT.create({
        detail: `${describeWorkerMcpField(field, id)} gave a value that is not set or not valid`,
      });
    };
  };
  const toAuth = (server: DescribedServer, index: number): AgentMcpServerAuth | undefined => {
    const { auth } = server;
    return auth?.type === "bearer"
      ? {
        ...auth,
        token: resolvable(server, index, "auth.token", auth.token, getSendableTokenSchema()),
      }
      : auth && {
        ...auth,
        headers: resolvable(
          server,
          index,
          "auth.headers",
          auth.headers,
          getSendableHeadersSchema(),
        ),
      } as AgentMcpServerAuth;
  };
  return described.map((server, index) => {
    const config = "transport" in server
      ? {
        ...server,
        transport: {
          ...server.transport,
          url: resolvable(server, index, "transport.url", server.transport.url, getUrlSchema()),
        },
        ...(server.auth ? { auth: toAuth(server, index) } : {}),
      } as AgentHttpMcpServerConfig
      : server;
    limitWorkerMcpListing(config);
    return config;
  });
}
