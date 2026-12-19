import { renamedPlatformToolNameCounterpart } from "#veryfront/tool/platform-tool-renames.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import type { HostToolSet } from "#veryfront/tool";

import {
  type HostedChildFileWriteFallbackLogger,
  isHostedChildTextProjectArtifactPrompt,
  withHostedChildRerunnableFileWriteFallbacks,
} from "./child-artifact-support.ts";
import {
  type HostedChildSteeringMutationHandler,
  wrapHostedChildSteeringMutationTool,
} from "./child-steering-tools.ts";
import {
  getForkRuntimeAllowedToolNames,
  getProviderNativeToolNames,
} from "../runtime/provider-native-tool-inventory.ts";
import {
  PROJECT_STEERING_FILE_MUTATION_TOOL_NAMES,
  type ProjectSteeringPaths,
} from "../project/steering-mutation.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";

const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;

/** Resolve legacy selectors only against an existing trusted canonical binding. */
function resolveHostedChildToolSelectors(
  names: readonly string[] | undefined,
  tools: HostToolSet,
): string[] | undefined {
  const isTrustedBinding = (name: string): boolean => {
    const descriptor = objectGetOwnPropertyDescriptor(tools, name);
    return descriptor !== undefined && objectHasOwn(descriptor, "value") &&
      hasTrustedHostToolProvenance(descriptor.value);
  };
  const resolveSelector = (name: string): string => {
    if (
      name.includes("__") || objectGetOwnPropertyDescriptor(tools, name) !== undefined
    ) return name;
    const canonicalName = `veryfront__${name}`;
    return isTrustedBinding(canonicalName) ? canonicalName : name;
  };
  return names === undefined ? undefined : [
    ...new Set(names.map((name) => {
      const resolved = resolveSelector(name);
      if (objectGetOwnPropertyDescriptor(tools, resolved) !== undefined) return resolved;
      // A selector under either name of a renamed platform tool selects the
      // trusted binding that exists under the other name.
      const renamed = renamedPlatformToolNameCounterpart(name);
      if (renamed === undefined) return resolved;
      const resolvedRenamed = resolveSelector(renamed);
      return isTrustedBinding(resolvedRenamed) ? resolvedRenamed : resolved;
    })),
  ];
}

/** Input payload for hosted child requested tools. */
export interface HostedChildRequestedToolsInput {
  prompt: string;
  requestedTools?: readonly string[];
  excludedTools?: ReadonlySet<string>;
  companionTools?: Readonly<Record<string, readonly string[]>>;
  sandboxToolNames?: readonly string[];
  artifactToolNames?: readonly string[];
  sandboxRequiredCuePattern?: RegExp;
  isTextArtifactPrompt?: (prompt: string) => boolean;
}

const DEFAULT_SANDBOX_TOOL_NAMES = ["bash", "readFile", "writeFile"].flatMap(
  (name) => [name, `veryfront__${name}`],
);
const DEFAULT_ARTIFACT_TOOL_NAMES = ["create_file", "update_file"].flatMap(
  (name) => [name, `veryfront__${name}`],
);

/** Default value for hosted child excluded tool names. */
export const DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "studio_panel_control",
  "studio_suggestions",
  "veryfront__studio_panel_control",
  "veryfront__studio_suggestions",
  "form_input",
  "veryfront__form_input",
  "invoke_agent",
  "veryfront__invoke_agent",
]);

/** Default value for hosted child requested tool companions. */
export const DEFAULT_HOSTED_CHILD_REQUESTED_TOOL_COMPANIONS: Readonly<
  Record<string, readonly string[]>
> = {
  create_file: ["update_file"],
  update_file: ["create_file"],
  veryfront__create_file: ["veryfront__update_file"],
  veryfront__update_file: ["veryfront__create_file"],
};

/** Default value for hosted child sandbox required cue pattern. */
export const DEFAULT_HOSTED_CHILD_SANDBOX_REQUIRED_CUE_PATTERN =
  /\b(bash|shell|terminal|command line|cli|\/workspace|workspace\/|python|node|npm|pnpm|yarn|curl|jq|csv|json|pdf|zip|unzip|archive|repo|git|test|build|script)\b/i;

/** Sanitize hosted child requested tools. */
export function sanitizeHostedChildRequestedTools(
  input: HostedChildRequestedToolsInput,
): string[] | undefined {
  const expandedTools = expandHostedChildRequestedTools({
    requestedTools: input.requestedTools,
    excludedTools: input.excludedTools,
    companionTools: input.companionTools,
  });
  if (!expandedTools) {
    return expandedTools;
  }

  if (
    !shouldPruneSandboxToolsFromHostedChildRequest({
      prompt: input.prompt,
      requestedTools: expandedTools,
      sandboxToolNames: input.sandboxToolNames ?? DEFAULT_SANDBOX_TOOL_NAMES,
      artifactToolNames: input.artifactToolNames ?? DEFAULT_ARTIFACT_TOOL_NAMES,
      sandboxRequiredCuePattern: input.sandboxRequiredCuePattern,
      isTextArtifactPrompt: input.isTextArtifactPrompt,
    })
  ) {
    return expandedTools;
  }

  const sandboxToolNames = new Set(input.sandboxToolNames ?? DEFAULT_SANDBOX_TOOL_NAMES);
  return expandedTools.filter((toolName) => !sandboxToolNames.has(toolName));
}

/** Expand hosted child requested tools helper. */
export function expandHostedChildRequestedTools(input: {
  requestedTools?: readonly string[];
  excludedTools?: ReadonlySet<string>;
  companionTools?: Readonly<Record<string, readonly string[]>>;
}): string[] | undefined {
  if (!input.requestedTools) {
    return undefined;
  }

  if (input.requestedTools.length === 0) {
    return [];
  }

  const expandedTools = new Set<string>();

  for (const toolName of input.requestedTools) {
    if (input.excludedTools?.has(toolName)) {
      continue;
    }

    expandedTools.add(toolName);

    for (const companionTool of input.companionTools?.[toolName] ?? []) {
      if (input.excludedTools?.has(companionTool)) {
        continue;
      }

      expandedTools.add(companionTool);
    }
  }

  return [...expandedTools];
}

/** Request payload for should prune sandbox tools from hosted child. */
export function shouldPruneSandboxToolsFromHostedChildRequest(input: {
  prompt: string;
  requestedTools?: readonly string[];
  sandboxToolNames?: readonly string[];
  artifactToolNames?: readonly string[];
  sandboxRequiredCuePattern?: RegExp;
  isTextArtifactPrompt?: (prompt: string) => boolean;
}): boolean {
  const requestedTools = input.requestedTools;
  if (!requestedTools?.length) {
    return false;
  }

  const sandboxToolNames = input.sandboxToolNames ?? DEFAULT_SANDBOX_TOOL_NAMES;
  if (!sandboxToolNames.some((toolName) => requestedTools.includes(toolName))) {
    return false;
  }

  const artifactToolNames = input.artifactToolNames ?? DEFAULT_ARTIFACT_TOOL_NAMES;
  if (!artifactToolNames.some((toolName) => requestedTools.includes(toolName))) {
    return false;
  }

  if (!input.isTextArtifactPrompt?.(input.prompt)) {
    return false;
  }

  if (!input.sandboxRequiredCuePattern) {
    return true;
  }

  return !matchesSandboxRequiredCue(input.sandboxRequiredCuePattern, input.prompt);
}

/** Result returned from hosted child fork runtime tool selection. */
export type HostedChildForkRuntimeToolSelectionResult =
  | {
    ok: true;
    forkTools: HostToolSet;
    availableToolNames?: string[];
  }
  | {
    ok: false;
    errorMessage: string;
  };

/** Result returned from default hosted child fork runtime tool preparation. */
export type DefaultHostedChildForkRuntimeToolPreparationResult =
  | {
    ok: true;
    forkTools: HostToolSet;
    availableToolNames: string[];
  }
  | {
    ok: false;
    errorMessage: string;
  };

/** Result returned from default hosted child fork tool assembly source. */
export type DefaultHostedChildForkToolAssemblySourceResult =
  | {
    ok: true;
    forkTools: HostToolSet;
    closeTooling?: () => Promise<void>;
    closeRuntime?: () => Promise<void>;
  }
  | {
    ok: false;
    errorMessage: string;
  };

/** Result returned from default hosted child fork tool assembly. */
export type DefaultHostedChildForkToolAssemblyResult =
  | {
    ok: true;
    forkTools: HostToolSet;
    availableToolNames: string[];
    closeTooling?: () => Promise<void>;
    closeRuntime?: () => Promise<void>;
  }
  | {
    ok: false;
    errorMessage: string;
  };

/** Select hosted child fork runtime tools helper. */
export function selectHostedChildForkRuntimeTools(input: {
  provider: string;
  forkModel?: string;
  /** Whether the fork model runs through Veryfront Cloud. */
  hostedModel?: boolean;
  forkTools: HostToolSet;
  requestedTools?: readonly string[];
}): HostedChildForkRuntimeToolSelectionResult {
  const requestedTools = resolveHostedChildToolSelectors(input.requestedTools, input.forkTools);
  if (requestedTools === undefined) {
    return {
      ok: true,
      forkTools: input.forkTools,
    };
  }

  if (requestedTools.length === 0) {
    return {
      ok: true,
      forkTools: {},
      availableToolNames: [],
    };
  }

  const providerNativeNames = new Set(
    getProviderNativeToolNames({
      provider: input.provider,
      model: input.forkModel,
      hosted: input.hostedModel,
    }),
  );
  const availableNames = new Set([
    ...getForkRuntimeAllowedToolNames({
      provider: input.provider,
      forkModel: input.forkModel,
      forkTools: input.forkTools,
    }),
    ...providerNativeNames,
  ]);
  const unavailableRequested = requestedTools.filter((toolName) => !availableNames.has(toolName));
  if (unavailableRequested.length > 0) {
    return {
      ok: false,
      errorMessage: `Requested fork tools not available in runtime: ${
        unavailableRequested.join(", ")
      }. Available: ${[...availableNames].sort(compareStrings).join(", ")}.`,
    };
  }

  const allowedSet = new Set(requestedTools);
  const forkTools: HostToolSet = {};
  for (const [toolName, toolDefinition] of Object.entries(input.forkTools)) {
    if (allowedSet.has(toolName)) {
      forkTools[toolName] = toolDefinition;
    }
  }

  const requestedAvailableToolNames = [...new Set(requestedTools)];
  const includesProviderNativeTool = requestedAvailableToolNames.some((toolName) =>
    providerNativeNames.has(toolName)
  );

  return {
    ok: true,
    forkTools,
    ...(includesProviderNativeTool ? { availableToolNames: requestedAvailableToolNames } : {}),
  };
}

/** Sanitize default hosted child requested tools. */
export function sanitizeDefaultHostedChildRequestedTools(input: {
  prompt: string;
  requestedTools?: readonly string[];
  excludedTools?: ReadonlySet<string>;
}): string[] | undefined {
  const excludedTools = input.excludedTools?.size
    ? new Set([...DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES, ...input.excludedTools])
    : DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES;
  return sanitizeHostedChildRequestedTools({
    prompt: input.prompt,
    requestedTools: input.requestedTools,
    excludedTools,
    companionTools: DEFAULT_HOSTED_CHILD_REQUESTED_TOOL_COMPANIONS,
    sandboxRequiredCuePattern: DEFAULT_HOSTED_CHILD_SANDBOX_REQUIRED_CUE_PATTERN,
    isTextArtifactPrompt: isHostedChildTextProjectArtifactPrompt,
  });
}

/** Select default hosted child fork runtime tools helper. */
export function selectDefaultHostedChildForkRuntimeTools(input: {
  provider: string;
  forkModel?: string;
  /** Whether the fork model runs through Veryfront Cloud. */
  hostedModel?: boolean;
  forkTools: HostToolSet;
  effectivePrompt: string;
  requestedTools?: readonly string[];
  allowedTools?: readonly string[];
  excludedTools?: ReadonlySet<string>;
}): HostedChildForkRuntimeToolSelectionResult {
  const requestedTools = resolveHostedChildToolSelectors(
    input.requestedTools ?? input.allowedTools,
    input.forkTools,
  );
  const allowedTools = resolveHostedChildToolSelectors(input.allowedTools, input.forkTools);
  const allowed = allowedTools === undefined ? undefined : new Set(allowedTools);
  const effectiveRequestedTools = sanitizeDefaultHostedChildRequestedTools({
    prompt: input.effectivePrompt,
    requestedTools,
    excludedTools: input.excludedTools,
  });

  const explicitNames = new Set(requestedTools ?? []);
  const availableNames = new Set(getForkRuntimeAllowedToolNames({
    provider: input.provider,
    forkModel: input.forkModel,
    forkTools: input.forkTools,
  }));
  return selectHostedChildForkRuntimeTools({
    provider: input.provider,
    forkModel: input.forkModel,
    hostedModel: input.hostedModel,
    forkTools: input.forkTools,
    requestedTools: effectiveRequestedTools?.filter((name) =>
      (allowed === undefined || allowed.has(name)) &&
      (explicitNames.has(name) || availableNames.has(name))
    ),
  });
}

/** Prepare default hosted child fork runtime tools. */
export function prepareDefaultHostedChildForkRuntimeTools(input: {
  provider: string;
  forkModel?: string;
  /** Whether the fork model runs through Veryfront Cloud. */
  hostedModel?: boolean;
  forkTools: HostToolSet;
  effectivePrompt: string;
  requestedTools?: readonly string[];
  allowedTools?: readonly string[];
  excludedTools?: ReadonlySet<string>;
  activeProjectId?: string | null;
  activeBranchId?: string | null;
  steeringPaths?: ProjectSteeringPaths;
  onSteeringMutation?: HostedChildSteeringMutationHandler;
  logger?: HostedChildFileWriteFallbackLogger;
}): DefaultHostedChildForkRuntimeToolPreparationResult {
  const selectedTools = selectDefaultHostedChildForkRuntimeTools({
    provider: input.provider,
    forkModel: input.forkModel,
    hostedModel: input.hostedModel,
    forkTools: input.forkTools,
    effectivePrompt: input.effectivePrompt,
    requestedTools: input.requestedTools,
    allowedTools: input.allowedTools,
    excludedTools: input.excludedTools,
  });
  if (!selectedTools.ok) {
    return selectedTools;
  }

  let forkTools = selectedTools.forkTools;
  const availableToolNames = selectedTools.availableToolNames ?? Object.keys(forkTools);
  for (const prefix of ["", "veryfront__"]) {
    forkTools = withHostedChildRerunnableFileWriteFallbacks({
      tools: forkTools,
      createToolName: `${prefix}create_file`,
      updateToolName: `${prefix}update_file`,
      logger: input.logger,
    });
  }

  for (const legacyName of PROJECT_STEERING_FILE_MUTATION_TOOL_NAMES) {
    for (const toolName of [legacyName, `veryfront__${legacyName}`]) {
      const toolDefinition = forkTools[toolName];
      if (!toolDefinition) continue;
      forkTools[toolName] = wrapHostedChildSteeringMutationTool({
        toolName: legacyName,
        toolDefinition,
        activeProjectId: input.activeProjectId,
        activeBranchId: input.activeBranchId,
        steeringPaths: input.steeringPaths,
        onMutation: input.onSteeringMutation,
      });
    }
  }

  return {
    ok: true,
    forkTools,
    availableToolNames,
  };
}

/** Prepare default hosted child fork tool assembly. */
export async function prepareDefaultHostedChildForkToolAssembly(input: {
  prepareToolSources: () => Promise<DefaultHostedChildForkToolAssemblySourceResult>;
  provider: string;
  forkModel?: string;
  /** Whether the fork model runs through Veryfront Cloud. */
  hostedModel?: boolean;
  effectivePrompt: string;
  requestedTools?: readonly string[];
  allowedTools?: readonly string[];
  excludedTools?: ReadonlySet<string>;
  activeProjectId?: string | null;
  activeBranchId?: string | null;
  steeringPaths?: ProjectSteeringPaths;
  onSteeringMutation?: HostedChildSteeringMutationHandler;
  logger?: HostedChildFileWriteFallbackLogger;
}): Promise<DefaultHostedChildForkToolAssemblyResult> {
  const toolSources = await input.prepareToolSources();
  if (!toolSources.ok) {
    return toolSources;
  }

  const preparedTools = prepareDefaultHostedChildForkRuntimeTools({
    provider: input.provider,
    forkModel: input.forkModel,
    hostedModel: input.hostedModel,
    forkTools: toolSources.forkTools,
    effectivePrompt: input.effectivePrompt,
    requestedTools: input.requestedTools,
    allowedTools: input.allowedTools,
    excludedTools: input.excludedTools,
    activeProjectId: input.activeProjectId,
    activeBranchId: input.activeBranchId,
    steeringPaths: input.steeringPaths,
    onSteeringMutation: input.onSteeringMutation,
    logger: input.logger,
  });
  if (!preparedTools.ok) {
    // Run both closers even if one rejects; closeRuntime tears down the live
    // sandbox and must not be skipped when closeTooling fails.
    await Promise.allSettled([toolSources.closeTooling?.(), toolSources.closeRuntime?.()]);
    return preparedTools;
  }

  return {
    ok: true,
    forkTools: preparedTools.forkTools,
    availableToolNames: preparedTools.availableToolNames,
    closeTooling: toolSources.closeTooling,
    closeRuntime: toolSources.closeRuntime,
  };
}

/** Builds default hosted child fork tool set. */
export function buildDefaultHostedChildForkToolSet(
  ...toolSets: readonly HostToolSet[]
): HostToolSet {
  const allTools: HostToolSet = {};
  for (const toolSet of toolSets) {
    for (const [name, definition] of Object.entries(toolSet)) {
      if (name.startsWith("veryfront__") && !hasTrustedHostToolProvenance(definition)) continue;
      allTools[name] = definition;
    }
  }

  const forkTools: HostToolSet = {};
  for (
    const [toolName, toolDefinition] of Object.entries(allTools).sort(([left], [right]) =>
      left.localeCompare(right)
    )
  ) {
    if (
      DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has(toolName) ||
      (toolName.startsWith("veryfront__") &&
        DEFAULT_HOSTED_CHILD_EXCLUDED_TOOL_NAMES.has(toolName.slice("veryfront__".length)))
    ) {
      continue;
    }

    forkTools[toolName] = toolDefinition;
  }

  return forkTools;
}

/** Builds hosted child tool description. */
export function buildHostedChildToolDescription(): string {
  return `Invoke a focused child agent on an isolated subtask.
Call multiple times in one response to run child agents in parallel.

Use when:
- Work can be isolated from the main conversation
- You need focused context without polluting the main thread
- A subtask benefits from different tools, model, or step limits
- You want the child result returned back to the main thread

This uses the shared child-run execution engine. Prefer this as the long-term child-work primitive.`;
}

function matchesSandboxRequiredCue(pattern: RegExp, prompt: string): boolean {
  const deterministicFlags = [...pattern.flags]
    .filter((flag) => flag !== "g" && flag !== "y")
    .join("");

  return new RegExp(pattern.source, deterministicFlags).test(prompt);
}
