/**************************
 * Agent type definitions
 **************************/

import type { ModelRuntime } from "#veryfront/provider/types.ts";
import type { Tool, ToolApprovalPolicy, ToolExecutionContext } from "#veryfront/tool";
import type { AgentToolApprovalRule } from "./tool-approval-rules.ts";
import type { AgentSecurityConfig } from "./agent-security-config.ts";
import type { ActsForPeopleDeclaration } from "#veryfront/tool/acts-for-person.ts";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { getTextFromMemoryParts, type Memory } from "#veryfront/agent/memory/memory-interface.ts";
import type { ChatSystemMessage } from "#veryfront/chat/types.ts";

// Re-export schema-based types
export type {
  AgentContext,
  AgentResponse,
  AgentStatus,
  BaseAgentResponse,
  EdgeConfig,
  MemoryConfig,
  Message,
  MessagePart,
  ModelProvider,
  StreamToolCall,
  ToolCall,
  ToolCallPart,
  ToolCallPartWithArgs,
  ToolCallPartWithInput,
  ToolResultPart,
} from "./schemas/index.ts";

// Import for use in interfaces and functions
import type {
  Message,
  MessagePart,
  ToolCall,
  ToolCallPart,
  ToolCallPartWithArgs,
  ToolCallPartWithInput,
} from "./schemas/index.ts";
import type { RuntimeAgentThinkingConfig } from "./runtime/agent-definition.ts";
import type { SkillSelector } from "#veryfront/skill/selector.ts";
import type { ToolResultContextLimits } from "#veryfront/agent/runtime/tool-result-context.ts";

/**
 * Model configuration string format: "provider/model-name"
 * Examples: "openai/gpt-4", "anthropic/claude-3-5-sonnet"
 */
export type ModelString = string;

// Import for use in AgentConfig
import type { EdgeConfig, MemoryConfig } from "./schemas/index.ts";

/**
 * One chat starter: inline text (`{ type: "prompt", title, prompt }`), a
 * reference to a project prompt (`{ type: "prompt", id }`), or a task
 * (`{ type: "task", id }`).
 *
 * A prompt reference names a prompt in `prompts/`. The starter label is the
 * prompt's `mcp.title`, else its `description`, else the id. Selecting it sends
 * the prompt's `suggestion`; the prompt is never rendered. A missing prompt, a
 * prompt with a required argument, or a prompt without a `suggestion` is left
 * out and logged.
 *
 * @example
 * ```ts
 * suggestions: [{ type: "prompt", id: "triageTicket" }]
 * ```
 */
export type Suggestion =
  | {
    type: "prompt";
    id?: never;
    title: string;
    prompt: string;
    description?: never;
    task?: never;
  }
  | {
    id: string;
    type: "prompt";
    title?: never;
    prompt?: never;
    description?: never;
    task?: never;
  }
  | {
    id: string;
    type: "task";
    title?: never;
    prompt?: never;
    description?: never;
    task?: never;
  };

/** Public API contract for suggestions. */
export interface Suggestions {
  welcomeMessage?: string;
  suggestions: Suggestion[];
}

/** Source configuration accepted for one suggestion. */
export type SuggestionConfig =
  | string
  | Suggestion
  | {
    type?: "prompt";
    title: string;
    prompt: string;
  };

/** Source configuration accepted for an agent's suggestions. */
export type SuggestionsConfig = Suggestions | SuggestionConfig[];

/**
 * Which calls to one MCP server's tools wait for human approval before they run.
 *
 * - `"never"` (the default when omitted): no call waits.
 * - `"always"`: every call to the server's tools waits.
 * - `{ tools }`: calls to the named tools wait; other tools run without approval.
 *
 * A gated call runs only after a checker approves it through the host's approval channel. A host
 * without one refuses the call, and the call never reaches the MCP server.
 */
export type AgentMcpToolApproval = "never" | "always" | { tools: string[] };

/**
 * Who may approve a gated MCP tool call, and how long it waits. The same fields as a local tool's
 * `approval` policy, without `summary`: the checker sees `Approve <tool> on <server>`.
 */
export type AgentMcpToolApprovalPolicy = Pick<
  ToolApprovalPolicy,
  "approvers" | "stepUpSeconds" | "quorum" | "expiresInSeconds" | "escalation"
>;

/** Policy for tools exposed by one MCP server. */
export interface AgentMcpToolPolicy {
  /** Expose only these tools. */
  allow?: string[];
  /** Never expose these tools; wins over `allow`. */
  deny?: string[];
  /** Calls that wait for human approval. Defaults to `"never"`. */
  approval?: AgentMcpToolApproval;
  /**
   * Who approves the calls `approval` gates, and how long they wait. Required with `approval` other than `"never"`:
   * there is no default approver, so `approvalPolicy.approvers` must name them.
   */
  approvalPolicy?: AgentMcpToolApprovalPolicy;
}

/** HTTP transport configuration for one MCP server. */
export interface AgentMcpHttpTransport {
  type: "http";
  url: string | ((context?: ToolExecutionContext) => string | Promise<string>);
}

/** Authentication configuration for one MCP server. */
export type AgentMcpServerAuth =
  | {
    type: "bearer";
    token: string | ((context?: ToolExecutionContext) => string | Promise<string>);
  }
  | {
    type: "headers";
    headers: HeadersInit | ((context?: ToolExecutionContext) => HeadersInit | Promise<HeadersInit>);
  };

/** Veryfront-owned MCP server kind. */
export type AgentVeryfrontMcpServerKind = "veryfront-api" | "veryfront-studio";

/** Veryfront API MCP server available to an agent. */
export interface AgentVeryfrontApiMcpServerConfig {
  kind: "veryfront-api";
  id?: string;
  toolPolicy?: AgentMcpToolPolicy;
}

/** Veryfront Studio MCP server available to an agent. */
export interface AgentVeryfrontStudioMcpServerConfig {
  kind: "veryfront-studio";
  /** Require Studio availability; defaults to true. */
  required?: boolean;
  id?: string;
  toolPolicy?: AgentMcpToolPolicy;
}

/** Veryfront-owned MCP server available to an agent. */
export type AgentVeryfrontMcpServerConfig =
  | AgentVeryfrontApiMcpServerConfig
  | AgentVeryfrontStudioMcpServerConfig;

/** HTTP MCP server available to an agent. */
export interface AgentHttpMcpServerConfig {
  id: string;
  kind?: "http";
  transport: AgentMcpHttpTransport;
  auth?: AgentMcpServerAuth;
  toolPolicy?: AgentMcpToolPolicy;
}

/** MCP server available to an agent. */
export type AgentMcpServerConfig = AgentHttpMcpServerConfig | AgentVeryfrontMcpServerConfig;

/** System instructions accepted by an agent runtime. */
export type AgentSystem = string | ChatSystemMessage[];

/**
 * Schema accepted by `outputSchema`, in either supported form.
 *
 * Erased over the schema's output type so a per-call override can be handed to
 * an agent of any configured output type.
 */
// deno-lint-ignore no-explicit-any -- generic erasure: accepts any concrete Schema<T>
export type AgentOutputSchema = Schema<any> | JsonSchema;

/** Output type inferred from a request-scoped `outputSchema`. */
export type InferAgentOutputSchema<TSchema> = TSchema extends Schema<infer TOutput> ? TOutput
  : TSchema extends JsonSchema ? unknown
  : never;

/** Configuration used by agent. */
// deno-lint-ignore no-explicit-any -- generic erasure: interface must accept any concrete AgentConfig instantiation
export interface AgentConfig<TOutput = any> {
  id?: string;
  /** Human-readable display name for registry and control-plane listings. */
  name?: string;
  /** Absolute avatar URL for registry, Studio, and chat identity surfaces. */
  avatarUrl?: string;
  /** Optional summary shown in registry and control-plane listings. */
  description?: string;
  /**
   * Set `false` for a sub-agent that people do not pick directly. It stays
   * callable as a delegate. Defaults to `true`.
   */
  listed?: boolean;
  /**
   * Optional model string in "provider/model" format.
   *
   * When omitted, Veryfront uses the Cloud default with hosted context, or
   * `openai/gpt-5.4-mini` with direct credentials. Set `"auto"` to choose
   * Veryfront Cloud when bootstrap credentials are present, otherwise a
   * configured direct provider key when one exists.
   */
  model?: ModelString;
  /**
   * System instructions as text or structured messages. Structured messages
   * preserve provider-specific metadata such as prompt-cache breakpoints.
   */
  system: AgentSystem | (() => AgentSystem) | (() => Promise<AgentSystem>);
  /**
   * Project this agent runs against. Rendered as a `<project_context>` block so
   * the agent knows the project reference and branch instead of asking for
   * them. Hosts that already compose a full call context (the hosted chat
   * runtime, project-runtime agent runs) supply it at that layer instead.
   */
  projectContext?: {
    projectId: string;
    branchId?: string | null;
  };
  /**
   * Use this property for host-supplied browser display facts rendered in an
   * `<environment_context>` block. It cannot replace the server-authored UTC
   * `<runtime_context>` snapshot for a run.
   */
  environmentContext?: string;
  /**
   * Project tools available to this agent.
   *
   * Set `false` to deny all callable host tools, including framework helpers.
   * Omit to expose no project tools. `true` authorizes the current scoped
   * catalog behind `veryfront__tool_search`; an explicit map exposes only those selected
   * schemas immediately.
   */
  tools?: boolean | Record<string, Tool | boolean>;
  /**
   * Load schemas immediately (eager), after discovery (deferred), or keep discovered
   * function schemas server-side and call through veryfront__tool_call (proxy).
   * Proxy retains direct schemas for bootstrap and provider-native tools.
   */
  toolLoading?: "eager" | "deferred" | "proxy";
  /**
   * Expose up to 16 exact authorized tool schemas immediately in deferred or proxy mode.
   * Other tools stay discoverable through `veryfront__tool_search`. In eager mode these
   * tools are kept when a provider's schema limit caps the catalog. This does
   * not grant tool access or replace the trusted skill loader. Applies to root
   * runs; hosted `invoke_agent` child runs do not apply it. Omit to keep the
   * runtime startup defaults.
   */
  eagerTools?: string[];
  /**
   * Best-effort initial schemas for up to 16 exact tool names. Only tools in the
   * final authorized, provider-visible catalog are exposed; missing or denied
   * tools are ignored. Does not grant access or displace required `eagerTools`
   * schemas when the model's tool limit is reached. Root runs only.
   */
  optionalEagerTools?: string[];
  /**
   * Return references for oversized model-facing tool results, with bounded
   * veryfront__get_tool_result reads. Raw results remain available to events and callbacks.
   * Omit or false to preserve inline result behavior.
   */
  toolResultContext?: boolean | ToolResultContextLimits;
  /**
   * Enable framework knowledge retrieval and select project-relative files.
   * true selects all knowledge; strings and arrays select paths or globs;
   * map entries grant or exclude paths, with exclusions taking precedence.
   * Omission, false, and empty selections do not enable the framework tool.
   * Where the framework reads the knowledge manifest, a path or glob that
   * matches no knowledge file fails the agent's knowledge search, naming the
   * agent and the entry; exclusions that match nothing are allowed. A native
   * hosted agent stream resolves its scope in Veryfront Cloud's search
   * endpoint, which validates the selector there instead.
   */
  knowledge?: boolean | string | string[] | Record<string, boolean>;
  /**
   * With knowledge enabled, the first model step of each user turn must call
   * the knowledge search tool, so an answer rests on a search made in that
   * run. Later steps choose freely. Not forced when the turn has one step left,
   * or when the model rejects a forced tool (Anthropic with thinking, Kimi).
   * Default true; false lets the model decide.
   */
  knowledgeSearchFirst?: boolean;
  /**
   * Exact registered agent ids this agent may call through scoped
   * `agent_<id>` tools. Each delegate keeps its own model, skills, and tools.
   */
  delegates?: string[];
  /**
   * Optional sandbox selection for runtime-owned sandbox tools such as `bash`.
   * `id` attaches to an existing sandbox session and detaches on run cleanup.
   * When omitted, sandbox tools lazily create a request/project-scoped session.
   */
  sandbox?: {
    id?: string;
    sandboxId?: string;
    sessionId?: string;
    projectId?: string;
  };
  /**
   * Provider-native tools executed by the selected model provider, such as
   * Anthropic `web_search` and `web_fetch`. Web search and web fetch are not
   * available on Veryfront-hosted models, because Veryfront processes hosted
   * inference in the EU only. See the Tools guide, "Web search and web fetch".
   */
  providerTools?: string[];
  /** Remote MCP servers available to this agent. */
  mcpServers?: AgentMcpServerConfig[];
  /**
   * Approval rules for every tool call this agent makes: its own tools, host and project tools, and MCP and other
   * remote tools. A matching call asks for approval even when the tool does not; every matching rule and the tool's
   * own policy combine, each strictness winning, and the call asks once. Every rule names its approvers.
   * `[{ tools: ["transfer_*"], approvers: [role("admin")] }, { destructive: true, approvers: [role("admin"), role("owner")] }]`.
   */
  toolApproval?: readonly AgentToolApprovalRule[];
  /**
   * Preview, not yet active: the delegated capabilities this agent may use to act for the person a
   * run acts for, grouped by tier. Each tool lists the ones it uses in its own `actsForPerson`.
   * Admin capabilities and `input_requests.answer` are refused. A declaration grants nothing: an
   * account admin and then the person still have to allow it.
   * `audiences` declares scopes of the account's delegated audiences by audience URI, in the same
   * tiers; a tool names one as `<audience URI>#<scope>`.
   * `{ read: ["projects.search"], write: ["schedules.pause"] }`.
   */
  actsForPeople?: ActsForPeopleDeclaration;
  maxSteps?: number;
  /** Maximum output tokens for each model call, including additive thinking tokens. */
  maxStepOutputTokens?: number;
  /**
   * The answers a workflow step asks this agent for, such as `["Urgent", "Normal", "Low"]`. A step that runs the agent
   * gets one of them as `object.answer`, which a later step or condition reads. Only workflow steps ask: the agent
   * answers chat and API callers in its own words. Ignored when the agent declares an `outputSchema`.
   */
  answers?: readonly string[];
  /**
   * Constrain every response to a schema, produced via `defineSchema((v) => …)`
   * (or any `SchemaValidator`-backed builder), or a raw JSON Schema object.
   *
   * The schema is mapped to the selected provider's native structured-output
   * field, and the model's text is parsed back into `response.data` (also available as `response.object`). A model
   * runtime that does not support structured output rejects the request rather
   * than dropping the schema. Raw JSON Schema is validated locally only when
   * the registered validator extension can compile JSON Schema.
   */
  outputSchema?: Schema<TOutput> | JsonSchema;
  /** Sampling temperature for model generation. Defaults to 0. */
  temperature?: number;
  /** Allow parallel provider tool calls. Omit to retain the provider default. */
  parallelToolCalls?: boolean;
  /** Provider-neutral reasoning / thinking configuration for hosted runtimes. */
  thinking?: RuntimeAgentThinkingConfig;
  streaming?: boolean;
  /**
   * Conversation memory persisted across `stream()` / `generate()` calls on this
   * instance. Omit for the stateless default: every call runs in isolation,
   * which keeps concurrent fan-out on a shared instance correct. When set, the
   * instance accumulates one shared conversation, so reuse it sequentially, not
   * across concurrent independent runs (use a separate instance per run for
   * that). Set `enabled: false` to force the stateless behavior explicitly.
   */
  memory?: MemoryConfig;
  middleware?: AgentMiddleware[];
  edge?: EdgeConfig;
  multimodal?: {
    vision?: boolean;
    audio?: boolean;
  };
  /** Restrict runtime model overrides to these "provider/model" strings. */
  allowedModels?: ModelString[];
  /**
   * Optional request-aware hook for overriding the resolved model runtime and
   * provider transport options on a per-call basis.
   */
  resolveModelTransport?: ModelTransportResolver;
  /**
   * Optional step-boundary hook for refreshing the runtime system prompt and
   * host-owned context during a long-lived run.
   */
  resolveRuntimeState?: RuntimeStateResolver;
  /**
   * Optional hook invoked after the runtime executes a configured local,
   * registry, integration, or remote tool and before the tool result is
   * persisted or streamed back to callers.
   */
  onToolResult?: ToolExecutionResultHandler;
  /**
   * Select visible skill IDs or this agent's own skill short names advertised
   * in this agent's system prompt and authorized for `veryfront__load_skill`.
   * - omitted or true: include every discovered skill visible to this agent
   * - string or string[]: select visible IDs, own short names, or glob patterns
   * - boolean map: positive grants minus exclusions; exclusions win
   * - empty selections, exclusion-only maps, or false: advertise no skills and do not authorize project or
   *   configured skills for `veryfront__load_skill`
   *
   * Discovery happens at startup via discoverAll().
   */
  skills?: SkillSelector;
  /**
   * Load an authorized skill root through the framework skill loader before
   * the first model call. Accepts at most one entry: an exact skill ID or the
   * agent's own short name. Skill references remain deferred. Hosted children
   * load only their own configured skill, never the parent's startup skill.
   * Omit or pass an empty list to start without a preloaded skill.
   */
  eagerSkills?: string[];
  /**
   * Prompt starters shown on an empty chat.
   *
   * Use a flat array for source and Studio compatibility. The wrapped
   * `{ welcomeMessage, suggestions }` form remains supported. Each entry is
   * inline text, `{ title, prompt }`, or a reference to a project prompt by id.
   *
   * @example
   * ```ts
   * suggestions: [
   *   "Summarize this ticket",
   *   { title: "Plan work", prompt: "Turn this idea into a concrete plan." },
   *   { type: "prompt", id: "triageTicket" },
   * ]
   * ```
   */
  suggestions?: SuggestionsConfig;
  /**
   * Default protections: prompt injection blocking, and masking of personal data
   * in complete answers. Set to `false` to disable them. Streamed answers are
   * masked only with `{ output: { filterStreamedPII: true } }`. Sub-agents that
   * have no own setting take that option over. Older frameworks running a separate
   * project run need an explicit setting. With the option on, reasoning text is masked too.
   */
  security?: false | AgentSecurityConfig;
}

/** Configuration used by resolved agent. */
// deno-lint-ignore no-explicit-any -- generic erasure: mirrors AgentConfig
export type ResolvedAgentConfig<TOutput = any> = AgentConfig<TOutput> & { model: ModelString };

/** Request payload for model transport. */
export interface ModelTransportRequest {
  agentId: string;
  requestedModel: ModelString;
  resolvedModel: ModelString;
  context?: Record<string, unknown>;
  mode: "generate" | "stream";
}

/** Provider-neutral reasoning / thinking option for model transport. */
export type RuntimeReasoningOption = {
  enabled?: boolean;
  effort?: "low" | "medium" | "high" | "max";
  budgetTokens?: number;
};

/** Optional per-model deadlines for one streaming model call. */
export interface ModelStreamTimeouts {
  /** Time allowed for the first output from each model call. */
  firstProgressTimeoutMs?: number;
  /** Time allowed between outputs after progress begins. */
  semanticIdleTimeoutMs?: number;
}

/** Public API contract for resolved model transport. */
export interface ResolvedModelTransport {
  model?: ModelRuntime;
  /**
   * Provider credential for this call, used instead of the provider key from
   * the environment. Supported for the built-in `openai`, `anthropic`,
   * `google` and `mistral` providers; the base URL still comes from the
   * environment. Cannot be combined with `model`. The credential is
   * authoritative: an `authorization` or API-key header in `headers` does not
   * replace it.
   *
   * Returning the property at all asks for the credential: an `undefined` or
   * otherwise invalid value fails the call instead of falling back to the
   * environment key. The call goes to the provider directly, even when the
   * model would otherwise route through Veryfront Cloud. The hook is not
   * called for a model that a private model resolver serves through Veryfront
   * Cloud, so a credential has no effect there.
   */
  credential?: string;
  headers?: HeadersInit;
  providerOptions?: Record<string, unknown>;
  reasoning?: RuntimeReasoningOption;
}

/** Public API contract for model transport resolver. */
export type ModelTransportResolver = (
  request: ModelTransportRequest,
) => ResolvedModelTransport | Promise<ResolvedModelTransport>;

/** Request payload for runtime state. */
export interface RuntimeStateRequest {
  agentId: string;
  mode: "generate" | "stream";
  step: number;
  /** Flattened system instructions kept for backward-compatible text transforms. */
  system: string;
  /** Structured system instructions, when the runtime has provider-specific metadata. */
  structuredSystem?: ChatSystemMessage[];
  messages: Message[];
  context?: Record<string, unknown>;
}

/** State for resolved runtime. */
export interface ResolvedRuntimeState {
  /** Replacement system instructions as text. */
  system?: string;
  /** Replacement structured system instructions with provider-specific metadata. */
  structuredSystem?: ChatSystemMessage[];
  context?: Record<string, unknown>;
}

/** Public API contract for runtime state resolver. */
export type RuntimeStateResolver = (
  request: RuntimeStateRequest,
) => ResolvedRuntimeState | undefined | Promise<ResolvedRuntimeState | undefined>;

export interface ToolExecutionResultRequest {
  agentId: string;
  mode: "generate" | "stream";
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  result: unknown;
  context?: ToolExecutionContext;
}

export type ToolExecutionResultHandler = (
  request: ToolExecutionResultRequest,
) => void | Promise<void>;

/** Tool map that replaces an agent's configured tools for one generate request. */
export type AgentGenerateToolReplacements = Record<string, Tool>;

// Import for use in AgentMiddleware
import type { AgentContext, AgentResponse } from "./schemas/index.ts";

/**
 * Public API contract for agent middleware. You must call `next` at most once during one
 * middleware invocation. The continuation becomes invalid when the middleware's
 * returned promise settles. Calling it again or after settlement rejects with
 * the registered `middleware-error`.
 */
export type AgentMiddleware = (
  context: AgentContext,
  next: () => Promise<AgentResponse>,
) => Promise<AgentResponse>;

// Utility functions for working with message parts and tool calls
/** Return text from parts. */
export function getTextFromParts(parts: MessagePart[]): string {
  return getTextFromMemoryParts(parts);
}

/** Check whether args is present. */
export function hasArgs(part: ToolCallPart): part is ToolCallPartWithArgs {
  return "args" in part && part.args !== undefined;
}

/** Input payload for has. */
export function hasInput(part: ToolCallPart): part is ToolCallPartWithInput {
  return "input" in part && part.input !== undefined;
}

/** Return tool arguments. */
export function getToolArguments(part: ToolCallPart): Record<string, unknown> {
  if (hasArgs(part)) return part.args;
  if (hasInput(part)) return part.input;

  const basePart = part as ToolCallPart;
  throw INVALID_ARGUMENT.create({
    detail:
      `Tool call part for "${basePart.toolName}" (${basePart.toolCallId}) missing both 'args' and 'input' fields`,
  });
}

/** Result returned from agent stream. */
export interface AgentStreamResult {
  toDataStreamResponse(options?: {
    headers?: Record<string, string>;
    status?: number;
    statusText?: string;
  }): Response;
}

/** Request payload accepted by `Agent.generate`. */
export interface AgentGenerateInput<
  TOutputSchema extends AgentOutputSchema | undefined = undefined,
> {
  input: string | Message[];
  context?: Record<string, unknown>;
  /** Override the agent's default model for this request. Must be in `allowedModels` if configured. */
  model?: ModelString;
  /** Override the maximum model output tokens for this request. */
  maxOutputTokens?: number;
  /**
   * Replace this agent's configured tools for this generate request only.
   * When present, only these tools are advertised and executable.
   */
  tools?: AgentGenerateToolReplacements;
  /**
   * @internal Retain framework skill loader tools while replacement tools are active.
   */
  retainSkillLoaderTools?: boolean;
  /**
   * Constrain this request to a schema, overriding `config.outputSchema`.
   * Omit to apply the configured schema, when there is one. When present, the
   * response type follows this override schema.
   */
  outputSchema?: TOutputSchema;
  /** Cancels the run when it aborts. */
  signal?: AbortSignal;
}

/** Request payload accepted by `Agent.stream`. */
export interface AgentStreamInput {
  input?: string;
  messages?: Message[];
  context?: Record<string, unknown>;
  /** Override the agent's default model for this request. Must be in `allowedModels` if configured. */
  model?: ModelString;
  /** Override the maximum model output tokens for this request. */
  maxOutputTokens?: number;
  onToolCall?: (toolCall: ToolCall) => void;
  onChunk?: (chunk: string) => void;
  /**
   * Receives the completed response, including parsed `data` when an
   * `outputSchema` applies (`object` is its compatibility alias). The payload is
   * the erased response type; use
   * `generate()` when the parsed value needs to arrive typed.
   */
  onFinish?: (response: AgentResponse) => void;
  /**
   * Constrain this request to a schema, overriding `config.outputSchema`.
   * Omit to apply the configured schema, when there is one.
   */
  outputSchema?: AgentOutputSchema;
  /** Cancels the run when it aborts. */
  signal?: AbortSignal;
}

/** Public API contract for agent. */
// deno-lint-ignore no-explicit-any -- generic erasure: interface must accept any concrete Agent instantiation
export interface Agent<TOutput = any> {
  id: string;
  config: ResolvedAgentConfig<TOutput>;

  generate<TOutputSchema extends AgentOutputSchema>(
    input: AgentGenerateInput<TOutputSchema> & { outputSchema: TOutputSchema },
  ): Promise<AgentResponse<InferAgentOutputSchema<TOutputSchema>>>;
  generate(input: AgentGenerateInput): Promise<AgentResponse<TOutput>>;

  stream(input: AgentStreamInput): Promise<AgentStreamResult>;

  /** Stream an HTTP response with optional context supplied by the route. */
  respond(request: Request, options?: { context?: Record<string, unknown> }): Promise<Response>;

  getMemory(): Memory<Message>;

  getMemoryStats(): Promise<{
    totalMessages: number;
    estimatedTokens: number;
    type: string;
  }>;

  clearMemory(): Promise<void>;
}
