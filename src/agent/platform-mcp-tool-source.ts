import { inheritConfirmingSource } from "#veryfront/tool/approval-start-gate.ts";
import {
  prepareInnerRemoteToolCall,
  registerRemoteCallPreparation,
} from "#veryfront/tool/prepared-remote-call.ts";
import { PERMISSION_DENIED } from "#veryfront/errors/internal.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import {
  filterPrivateArray,
  forEachPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  slicePrivateArray,
} from "#veryfront/security/private-array.ts";
import {
  privateTextIncludes,
  privateTextSlice,
  privateTextStartsWith,
} from "#veryfront/security/private-text.ts";
import type { RemoteToolSource, ToolDefinition, ToolExecutionContext } from "#veryfront/tool";
import {
  hasAdaptedPlatformSource,
  markAdaptedPlatformSource,
} from "#veryfront/tool/platform-source-provenance.ts";
import {
  currentPlatformToolName,
  renamedPlatformToolNameCounterpart,
} from "#veryfront/tool/platform-tool-renames.ts";
import { listedPlatformToolInput } from "#veryfront/tool/platform-tool-input-renames.ts";
import type { AgentMcpToolPolicy } from "./types.ts";

/** Adapt an authenticated, access-filtered platform catalog. */
export function createPlatformMcpCatalogSource(
  source: RemoteToolSource,
  definitions: readonly ToolDefinition[],
  currentRun?: Pick<ToolExecutionContext, "runId" | "runIdBindsToolAuthorization">,
): {
  source: RemoteToolSource;
  definitions: ToolDefinition[];
  aliases: ReadonlyMap<string, string>;
} {
  const currentRunId = trustedCurrentRunId(currentRun);
  const aliases = createPrivateMap<string, string>();
  const catalog: ToolDefinition[] = [];
  const names = createPrivateSet<string>();
  const parameters = createPrivateMap<string, unknown>();
  // Prefer an explicitly published canonical definition over a bare wire name.
  // Tool names decide aliases and dispatch, so they are read with captured
  // string and array operations that project code cannot replace.
  const canonicalNames = createPrivateSet(mapPrivateArray(definitions, ({ name }) => name));
  forEachPrivateArray(definitions, (definition) => {
    const qualified = privateTextIncludes(definition.name, "__");
    if (!qualified && canonicalNames.has(`veryfront__${definition.name}`)) return;
    // A renamed tool listed under both names is published once, under its current name.
    const currentName = currentPlatformToolName(definition.name);
    if (
      currentName !== definition.name &&
      (canonicalNames.has(currentName) ||
        canonicalNames.has(platformMcpLegacyName(currentName)) ||
        canonicalNames.has(`veryfront__${currentName}`))
    ) return;
    const name = qualified ? definition.name : `veryfront__${definition.name}`;
    if (names.has(name)) return;
    names.add(name);
    parameters.set(name, definition.parameters);
    if (name !== definition.name) aliases.set(name, definition.name);
    pushPrivateArray(catalog, buildPlatformCatalogDefinition(definition, name, currentRunId));
  });
  const wireCall = (calledName: string, args: Record<string, unknown>) => {
    // A call under the previous name of a renamed tool reaches the listed current one.
    const name = names.has(calledName) ? calledName : currentPlatformToolName(calledName);
    if (!names.has(name)) {
      throw PERMISSION_DENIED.create({
        detail: `Tool "${calledName}" is not in the platform catalog`,
      });
    }
    return {
      name: aliases.get(name) ?? name,
      args: bindCurrentRun(
        name,
        listedPlatformToolInput(name, args, parameters.get(name)),
        currentRunId,
      ),
    };
  };
  const catalogSource: RemoteToolSource = markAdaptedPlatformSource({
    id: source.id,
    // The catalog wrapper is what callers retain, so it must release the raw
    // source's negotiated sessions.
    ...(source.dispose ? { dispose: (context) => source.dispose!(context) } : {}),
    listTools: async () => slicePrivateArray(catalog),
    executeTool: (calledName, args, context) => {
      const call = wireCall(calledName, args);
      return source.executeTool(call.name, call.args, context);
    },
  });
  return {
    definitions: catalog,
    aliases,
    source: registerRemoteCallPreparation(catalogSource, (calledName, args, context) => {
      const call = wireCall(calledName, args);
      return prepareInnerRemoteToolCall(source, call.name, call.args, context);
    }),
  };
}

function buildPlatformCatalogDefinition(
  definition: ToolDefinition,
  name: string,
  currentRunId: string | undefined,
): ToolDefinition {
  return {
    ...definition,
    name,
    ...(name === "veryfront__get_run" && currentRunId
      ? {
        parameters: {
          ...definition.parameters,
          ...(definition.parameters.required
            ? {
              required: filterPrivateArray(
                definition.parameters.required,
                (key) => key !== "run_id",
              ),
            }
            : {}),
        },
      }
      : {}),
  };
}

/** Only canonical control-plane run identities can default get_run arguments. */
function trustedCurrentRunId(
  context?: Pick<ToolExecutionContext, "runId" | "runIdBindsToolAuthorization">,
): string | undefined {
  const id = context?.runId;
  return context?.runIdBindsToolAuthorization === true && typeof id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    ? id
    : undefined;
}

function bindCurrentRun(
  name: string,
  args: Record<string, unknown>,
  runId?: string,
): Record<string, unknown> {
  return name === "veryfront__get_run" && runId && !Object.hasOwn(args, "run_id")
    ? { ...args, run_id: runId }
    : args;
}

/** Apply platform MCP policy entries to both catalog spellings. */
export function withPlatformMcpPolicyAliases(
  policy: AgentMcpToolPolicy | undefined,
): AgentMcpToolPolicy | undefined {
  if (!policy) return policy;
  return {
    ...policy,
    get allow() {
      const names = policy.allow;
      return names === undefined ? undefined : withPlatformMcpToolNameAliases(names);
    },
    get deny() {
      const names = policy.deny;
      return names === undefined ? undefined : withPlatformMcpToolNameAliases(names);
    },
    get approval() {
      const approval = policy.approval;
      // Only a well-formed tool list is expanded; any other value passes through to validation.
      if (
        approval === null || typeof approval !== "object" || isArrayValue(approval) ||
        !isArrayValue((approval as { tools?: unknown }).tools)
      ) {
        return approval;
      }
      return { ...approval, tools: withPlatformMcpToolNameAliases(approval.tools) };
    },
  };
}

const isArrayValue = Array.isArray;

/**
 * Expand platform tool selectors to their accepted bare and canonical spellings.
 * A selector for either name of a renamed tool covers both names of that tool.
 */
export function withPlatformMcpToolNameAliases(names: readonly string[]): string[] {
  const expanded = createPrivateSet<string>();
  const addSpellings = (name: string): void => {
    expanded.add(name);
    const legacyName = platformMcpLegacyName(name);
    if (!legacyName || privateTextIncludes(legacyName, "__")) return;
    expanded.add(legacyName);
    expanded.add(`veryfront__${legacyName}`);
  };
  forEachPrivateArray(names, (name) => {
    addSpellings(name);
    const renamed = renamedPlatformToolNameCounterpart(name);
    if (renamed !== undefined) addSpellings(renamed);
  });
  return [...expanded];
}

/** Translate a platform selector at the authenticated API boundary. */
export function platformMcpLegacyName(name: string): string {
  // Policy and run-ceiling checks rely on this translation, so it uses
  // captured string methods that project code cannot replace.
  if (!privateTextStartsWith(name, "veryfront__")) return name;
  const legacyName = privateTextSlice(name, "veryfront__".length);
  return legacyName && !privateTextIncludes(legacyName, "__") ? legacyName : name;
}

/** Adapt a live platform catalog without retaining project or credential state. */
export function createLivePlatformMcpSource(
  source: RemoteToolSource,
  currentRun?: Pick<ToolExecutionContext, "runId" | "runIdBindsToolAuthorization">,
): RemoteToolSource {
  if (hasAdaptedPlatformSource(source) && currentRun === undefined) return source;
  // Keep only wire-name translations. The wrapped source still checks the
  // current project, credentials, access profile, and policy during execution.
  let wireNames = createPrivateMap<string, string>();
  let parameters = createPrivateMap<string, unknown>();
  const listTools = async (context?: ToolExecutionContext): Promise<ToolDefinition[]> => {
    const catalog = createPlatformMcpCatalogSource(
      source,
      await source.listTools(context),
      currentRun ?? context,
    );
    wireNames = createPrivateMap<string, string>();
    parameters = createPrivateMap<string, unknown>();
    forEachPrivateArray(catalog.definitions, ({ name, parameters: listed }) => {
      parameters.set(name, listed);
      wireNames.set(name, catalog.aliases.get(name) ?? name);
    });
    return catalog.definitions;
  };
  const wireCall = async (
    name: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext | undefined,
  ) => {
    if (!wireNames.has(name)) await listTools(context);
    // A call under the previous name of a renamed tool reaches the listed current one.
    const listedName = wireNames.has(name) ? name : currentPlatformToolName(name);
    const wireName = wireNames.get(listedName);
    if (!wireName) {
      throw PERMISSION_DENIED.create({ detail: `Tool "${name}" is not in the platform catalog` });
    }
    return {
      name: wireName,
      args: bindCurrentRun(
        name,
        listedPlatformToolInput(listedName, args, parameters.get(listedName)),
        trustedCurrentRunId(currentRun ?? context),
      ),
    };
  };
  const live: RemoteToolSource = markAdaptedPlatformSource({
    id: source.id,
    ...(source.dispose ? { dispose: (context) => source.dispose!(context) } : {}),
    listTools,
    executeTool: async (name, args, context) => {
      const call = await wireCall(name, args, context);
      return source.executeTool(call.name, call.args, context);
    },
  });
  registerRemoteCallPreparation(live, async (name, args, context) => {
    const call = await wireCall(name, args, context);
    return await prepareInnerRemoteToolCall(source, call.name, call.args, context);
  });
  return inheritConfirmingSource(source, live);
}
