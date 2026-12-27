import { readOwnProperty } from "#veryfront/security/own-data-property.ts";
import {
  filterPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  slicePrivateArray,
} from "#veryfront/security/private-array.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { normalizeToolDisplay } from "./display.ts";
import { readSensitiveArguments } from "./sensitive-arguments.ts";
import {
  carryCoveredToolCall,
  describeToolApproval,
  readToolApprovalMetadata,
} from "./approval.ts";
import { copyToolDiscoveryMetadata } from "./discovery-metadata.ts";
import { readRegisteredMcpServer } from "./registered-mcp-server.ts";
import { isToolAllowedBySourcePolicy } from "./platform-tool-policy.ts";
import { hasTrustedPlatformSource } from "./platform-source-provenance.ts";
import { listedPlatformToolInput } from "./platform-tool-input-renames.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { INPUT_VALIDATION_FAILED, PERMISSION_DENIED } from "#veryfront/errors";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { HostToolTraceRunner } from "./tracing.ts";
import type { RemoteToolSource, ToolDefinition, ToolExecutionContext } from "./types.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { inheritTerminalRunControl } from "#veryfront/agent/runtime/terminal-run-control.ts";

/** Options accepted by project-scoped remote tool. */
export type ProjectScopedRemoteToolOptions = {
  projectNavigationToolNames?: readonly string[];
};

/** Public API contract for project-scoped remote tool default project ID. */
export type ProjectScopedRemoteToolDefaultProjectId =
  | string
  | null
  | undefined
  | (() => string | null | undefined);

/** Options accepted by project-scoped remote tool catalog. */
export type ProjectScopedRemoteToolCatalogOptions = {
  source: RemoteToolSource;
  defaultProjectId?: ProjectScopedRemoteToolDefaultProjectId;
  allowedToolNames?: ReadonlySet<string> | null;
  projectScopedRemoteToolOptions?: ProjectScopedRemoteToolOptions;
  filterToolDefinitions?: (input: {
    source: RemoteToolSource;
    toolDefinitions: readonly ToolDefinition[];
    activeProjectId: string | null;
    context?: ToolExecutionContext;
  }) => Promise<ToolDefinition[]> | ToolDefinition[];
  /**
   * Called once when an execution names a tool the listed catalog does not
   * advertise, before the call is refused. Return `true` when the next listing
   * refetches the catalog, so the tool is looked up once more.
   */
  refreshToolDefinitions?: () => boolean;
};

/** Public API contract for project-scoped remote tool definitions. */
export type ProjectScopedRemoteToolDefinitions = {
  activeProjectId: string | null;
  toolDefinitions: ToolDefinition[];
};

/** Input payload for project-scoped remote tool execution. */
export type ProjectScopedRemoteToolExecutionInput = {
  toolName: string;
  toolInput: Record<string, unknown>;
  context?: ToolExecutionContext;
};

/** Public API contract for project-scoped remote tool execution. */
export type ProjectScopedRemoteToolExecution = ProjectScopedRemoteToolDefinitions & {
  toolDefinition: ToolDefinition;
  toolInput: Record<string, unknown>;
  executeContext: ToolExecutionContext | undefined;
};

/** Public API contract for project-scoped remote tool catalog. */
export type ProjectScopedRemoteToolCatalog = {
  id: string;
  listActiveToolDefinitions(
    context?: ToolExecutionContext,
  ): Promise<ProjectScopedRemoteToolDefinitions>;
  listTools(context?: ToolExecutionContext): Promise<ToolDefinition[]>;
  prepareExecution(
    input: ProjectScopedRemoteToolExecutionInput,
  ): Promise<ProjectScopedRemoteToolExecution>;
};

/** Options accepted by list project-scoped remote tool name. */
export type ListProjectScopedRemoteToolNameOptions = {
  sourceIntegrationPolicy?: SourceIntegrationPolicyManifest;
  projectId: string | null;
  context?: ToolExecutionContext;
  projectScopedRemoteToolOptions?: ProjectScopedRemoteToolOptions;
};

function getProjectNavigationToolNames(
  options: ProjectScopedRemoteToolOptions,
): ReadonlySet<string> {
  return new Set(options.projectNavigationToolNames ?? []);
}

function getRequiredToolProperties(toolDefinition: ToolDefinition): string[] {
  const parameters = snapshotToolParameters(toolDefinition);
  const required = parameters.required;
  return Array.isArray(required)
    ? required.filter((property): property is string => typeof property === "string")
    : [];
}

function snapshotToolParameters(
  toolDefinition: ToolDefinition,
): Record<string, unknown> {
  const snapshot = snapshotBoundedJsonValue(toolDefinition.parameters);
  if (
    !snapshot.success ||
    typeof snapshot.value !== "object" ||
    snapshot.value === null ||
    Array.isArray(snapshot.value)
  ) {
    throw new TypeError(
      `Tool "${toolDefinition.name}" parameters must be a bounded JSON Schema object`,
    );
  }
  return snapshot.value;
}

function requiresActiveProject(
  toolDefinition: ToolDefinition,
  options: ProjectScopedRemoteToolOptions,
): boolean {
  if (isProjectNavigationRemoteTool(toolDefinition.name, options)) {
    return false;
  }

  if (acceptsProjectReference(toolDefinition)) {
    return true;
  }

  return getRequiredToolProperties(toolDefinition).includes("project_id");
}

function requiresProjectReference(toolDefinition: ToolDefinition): boolean {
  return getRequiredToolProperties(toolDefinition).includes("project_reference");
}

function hasToolProperty(toolDefinition: ToolDefinition, property: string): boolean {
  const properties = snapshotToolParameters(toolDefinition).properties;
  return typeof properties === "object" && properties !== null &&
    Object.prototype.hasOwnProperty.call(properties, property);
}

function acceptsProjectReference(toolDefinition: ToolDefinition): boolean {
  return requiresProjectReference(toolDefinition) ||
    hasToolProperty(toolDefinition, "project_reference");
}

function isMissingRequiredToolInput(value: unknown): boolean {
  return value === undefined || value === null ||
    (typeof value === "string" && value.trim().length === 0);
}

function validateRequiredToolInput(input: {
  toolDefinition: ToolDefinition | undefined;
  toolInput: Record<string, unknown>;
}): void {
  if (!input.toolDefinition) {
    return;
  }

  const missingProperties = getRequiredToolProperties(input.toolDefinition).filter((property) => {
    const descriptor = Object.getOwnPropertyDescriptor(input.toolInput, property);
    return !descriptor || !("value" in descriptor) ||
      isMissingRequiredToolInput(descriptor.value);
  });
  if (missingProperties.length === 0) {
    return;
  }

  throw INPUT_VALIDATION_FAILED.create({
    detail: `Tool "${input.toolDefinition.name}" requires input: ${missingProperties.join(", ")}`,
  });
}

/** Check whether a remote tool is project-navigation scoped. */
export function isProjectNavigationRemoteTool(
  toolName: string,
  options: ProjectScopedRemoteToolOptions = {},
): boolean {
  if (toolName.length === 0) {
    return false;
  }

  const names = getProjectNavigationToolNames(options);
  return names.has(toolName) ||
    [...names].some((name) => !name.includes("__") && toolName === `veryfront__${name}`);
}

/** Check whether a remote tool name is allowed. */
export function isRemoteToolNameAllowed(
  toolName: string,
  allowedToolNames: ReadonlySet<string> | null | undefined,
): boolean {
  return !allowedToolNames || allowedToolNames.has(toolName);
}

/** Filter project-scoped remote tool definitions. */
export function filterProjectScopedRemoteToolDefinitions(
  toolDefinitions: readonly ToolDefinition[],
  projectId: string | null,
  options: ProjectScopedRemoteToolOptions = {},
): ToolDefinition[] {
  if (projectId) {
    return slicePrivateArray(toolDefinitions);
  }

  return filterPrivateArray(
    toolDefinitions,
    (toolDefinition) => !requiresActiveProject(toolDefinition, options),
  );
}

/** Input payload for hydrate project-scoped remote tool. */
export function hydrateProjectScopedRemoteToolInput(input: {
  toolDefinition: ToolDefinition | undefined;
  activeProjectId: string | null;
  toolInput: Record<string, unknown>;
  projectScopedRemoteToolOptions?: ProjectScopedRemoteToolOptions;
}): Record<string, unknown> {
  if (
    !input.toolDefinition || !input.activeProjectId ||
    !acceptsProjectReference(input.toolDefinition)
  ) {
    return input.toolInput;
  }

  // Project-navigation tools legitimately target a model-chosen project.
  if (
    isProjectNavigationRemoteTool(
      input.toolDefinition.name,
      input.projectScopedRemoteToolOptions ?? {},
    )
  ) {
    return input.toolInput;
  }

  const projectReferenceDescriptor = Object.getOwnPropertyDescriptor(
    input.toolInput,
    "project_reference",
  );
  // Integration catalog reads do not select private connection readiness. That
  // mode requires project_reference and tool_name together; adding only the
  // project would turn a valid catalog lookup into an invalid selection request.
  if (
    (input.toolDefinition.name === "get_integration" ||
      input.toolDefinition.name === "veryfront__get_integration") &&
    !requiresProjectReference(input.toolDefinition) &&
    hasToolProperty(input.toolDefinition, "tool_name") &&
    !projectReferenceDescriptor &&
    !Object.getOwnPropertyDescriptor(input.toolInput, "tool_name")
  ) {
    return input.toolInput;
  }
  if (
    projectReferenceDescriptor &&
    "value" in projectReferenceDescriptor &&
    projectReferenceDescriptor.value === input.activeProjectId
  ) {
    return input.toolInput;
  }

  const snapshot = snapshotBoundedJsonValue(input.toolInput);
  if (
    !snapshot.success ||
    typeof snapshot.value !== "object" ||
    snapshot.value === null ||
    Array.isArray(snapshot.value)
  ) {
    throw new TypeError(
      `Tool "${input.toolDefinition.name}" input must be a bounded JSON object`,
    );
  }
  return {
    ...snapshot.value,
    project_reference: input.activeProjectId,
  };
}

function normalizeProjectId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Resolves project-scoped remote tool project ID. */
export function resolveProjectScopedRemoteToolProjectId(
  context: ToolExecutionContext | undefined,
  defaultProjectId: string | null | undefined,
): string | null {
  return normalizeProjectId(context?.projectId) ?? normalizeProjectId(defaultProjectId);
}

/** The project a call with `context` goes to now. */
function resolveActiveRemoteToolProjectId(
  context: ToolExecutionContext | undefined,
  defaultProjectId: ProjectScopedRemoteToolDefaultProjectId,
): string | null {
  return resolveProjectScopedRemoteToolProjectId(
    context,
    resolveDefaultProjectId(defaultProjectId),
  );
}

/**
 * @internal An approval can take long. A call prepared before it is sent only to the project it was
 * prepared for, and only while `catalog` still lists the tool.
 */
export async function assertPreparedRemoteToolCall(
  catalog: Pick<ProjectScopedRemoteToolCatalog, "id" | "listTools">,
  call: { toolName: string; activeProjectId: string | null },
  context: ToolExecutionContext | undefined,
  defaultProjectId: ProjectScopedRemoteToolDefaultProjectId,
): Promise<void> {
  const definitions = await catalog.listTools(context);
  // After the listing, which can take a while itself.
  if (resolveActiveRemoteToolProjectId(context, defaultProjectId) !== call.activeProjectId) {
    throw PERMISSION_DENIED.create({
      detail:
        `The active project changed before "${call.toolName}" was sent. The call did not run.`,
    });
  }
  for (let index = 0; index < definitions.length; index++) {
    if (definitions[index]?.name === call.toolName) return;
  }
  throw PERMISSION_DENIED.create({
    detail: `Tool "${call.toolName}" is not advertised by remote source "${catalog.id}"`,
  });
}

function resolveDefaultProjectId(
  defaultProjectId: ProjectScopedRemoteToolDefaultProjectId,
): string | null {
  const resolvedProjectId = typeof defaultProjectId === "function"
    ? defaultProjectId()
    : defaultProjectId;
  return normalizeProjectId(resolvedProjectId);
}

/** @internal The context a call to `activeProjectId` is sent with. */
export function withActiveProjectContext(
  context: ToolExecutionContext | undefined,
  activeProjectId: string | null,
): ToolExecutionContext | undefined {
  if (!activeProjectId) {
    return context;
  }

  if (context?.projectId === activeProjectId) {
    return context;
  }

  return inheritTerminalRunControl(context, {
    ...(context ?? {}),
    projectId: activeProjectId,
  });
}

function snapshotToolInput(
  toolName: string,
  value: unknown,
): Record<string, unknown> {
  const snapshot = snapshotBoundedJsonValue(value);
  if (
    !snapshot.success ||
    typeof snapshot.value !== "object" ||
    snapshot.value === null ||
    Array.isArray(snapshot.value)
  ) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: `Tool "${toolName}" input must be a bounded JSON object`,
    });
  }
  return snapshot.value;
}

function normalizeToolDefinitions(
  sourceId: string,
  definitions: readonly ToolDefinition[],
): ToolDefinition[] {
  const names = new Set<string>();
  if (!Array.isArray(definitions)) {
    throw new TypeError(`Remote source "${sourceId}" returned a malformed tool definition list`);
  }
  const result: ToolDefinition[] = [];
  const length = definitions.length;
  for (let index = 0; index < length; index++) {
    const definition: ToolDefinition | undefined = Object.hasOwn(definitions, index)
      ? definitions[index]
      : undefined;
    const name = definition?.name;
    const description = definition?.description;
    if (
      typeof definition !== "object" || definition === null ||
      typeof name !== "string" || name.length === 0 || typeof description !== "string"
    ) {
      throw new TypeError(
        `Remote source "${sourceId}" returned a malformed tool definition at index ${index}`,
      );
    }
    if (names.has(name)) {
      throw new TypeError(
        `Remote source "${sourceId}" advertised duplicate tool name "${name}"`,
      );
    }
    names.add(name);

    const registeredMcpServer = readRegisteredMcpServer(definition);
    const normalized: ToolDefinition = {
      name,
      description,
      parameters: snapshotToolParameters(definition),
      ...(registeredMcpServer ? { registeredMcpServer } : {}),
    };
    const outputDescriptor = Object.getOwnPropertyDescriptor(definition, "outputSchema");
    if (outputDescriptor && !("value" in outputDescriptor)) {
      throw new TypeError(
        `Remote source "${sourceId}" returned an accessor output schema for tool "${name}"`,
      );
    }
    if (outputDescriptor?.value !== undefined) {
      const output = snapshotBoundedJsonValue(outputDescriptor.value);
      if (
        !output.success || typeof output.value !== "object" ||
        output.value === null || Array.isArray(output.value)
      ) {
        throw new TypeError(
          `Remote source "${sourceId}" returned a malformed output schema for tool "${name}"`,
        );
      }
      normalized.outputSchema = output.value;
    }
    const display = normalizeToolDisplay(
      Object.getOwnPropertyDescriptor(definition, "display")?.value,
    );
    if (display) normalized.display = display;
    const sensitiveArguments = readSensitiveArguments(definition, name);
    if (sensitiveArguments) normalized.sensitiveArguments = sensitiveArguments;
    const approval = Object.getOwnPropertyDescriptor(definition, "approval")?.value;
    if (approval !== undefined) {
      normalized.approval = describeToolApproval(readToolApprovalMetadata(approval, name));
    }
    copyToolDiscoveryMetadata(definition, normalized);
    const title = definition.title;
    if (title !== undefined) {
      if (typeof title !== "string" || title.length === 0) {
        throw new TypeError(
          `Remote source "${sourceId}" returned a malformed title for tool "${name}"`,
        );
      }
      normalized.title = title;
    }
    const rawAnnotations = readOwnProperty(definition, "annotations");
    if (rawAnnotations !== undefined) {
      const annotations = snapshotBoundedJsonValue(rawAnnotations);
      if (
        !annotations.success ||
        typeof annotations.value !== "object" ||
        annotations.value === null ||
        Array.isArray(annotations.value)
      ) {
        throw new TypeError(
          `Remote source "${sourceId}" returned malformed annotations for tool "${name}"`,
        );
      }
      normalized.annotations = annotations.value;
    }
    pushPrivateArray(result, normalized);
  }
  return result;
}

/** Create project-scoped remote tool catalog. */
export function createProjectScopedRemoteToolCatalog(
  input: ProjectScopedRemoteToolCatalogOptions,
): ProjectScopedRemoteToolCatalog {
  return createScopedCatalogWithVisibility(input);
}

const cloneCatalog = globalThis.structuredClone?.bind(globalThis);
const freeze = Object.freeze;
const setPrototypeOf = Object.setPrototypeOf;
const hasOwn = Object.hasOwn;

// Only clone private, validated data. Structured clone restores ordinary
// prototypes and writable fields, so restore the two metadata contracts.
function copyNormalizedCatalog(snapshot: ToolDefinition[]): ToolDefinition[] {
  const copy = cloneCatalog(snapshot);
  for (let index = 0; index < copy.length; index++) {
    const tool = copy[index]!;
    if (hasOwn(tool, "display")) freeze(tool.display);
    if (hasOwn(tool, "sensitiveArguments")) freeze(tool.sensitiveArguments);
    if (hasOwn(tool, "discovery")) setPrototypeOf(tool.discovery!, null);
  }
  return copy;
}

type ToolListing = Pick<RemoteToolSource, "listTools">;
type ProjectNameReader = (context: ToolExecutionContext) => Promise<{ name: string }[]>;

// Replacing listTools can introduce a new filter. Use a name reader only
// while all the listing functions it wraps are still in place.
const projectNameReaders = createPrivateWeakStore<
  ToolListing,
  () => ProjectNameReader | undefined
>();
const ownDescriptor = Object.getOwnPropertyDescriptor;

function registerProjectNameReader(
  source: ToolListing,
  read: ProjectNameReader,
  parent?: () => ProjectNameReader | undefined,
) {
  const listTools = source.listTools;
  projectNameReaders.set(
    source,
    () =>
      ownDescriptor(source, "listTools")?.value === listTools && (!parent || parent())
        ? read
        : undefined,
  );
}

/** @internal Preserve name-only discovery through a wrapper that applies the same filters. */
export function withProjectNameReader<T extends RemoteToolSource>(
  source: ToolListing,
  wrapper: T,
  wrap: (read: ProjectNameReader) => ProjectNameReader,
): T {
  const parent = projectNameReaders.get(source);
  const read = parent?.();
  if (read) registerProjectNameReader(wrapper, wrap(read), parent);
  return wrapper;
}

/** @internal Resolve name visibility without exposing the normalized schemas to the selector. */
export function createScopedCatalogWithVisibility(
  input: ProjectScopedRemoteToolCatalogOptions,
  resolveVisibility?: (
    projectId: string | null,
    context?: ToolExecutionContext,
    prepareCatalog?: () => void,
  ) => Promise<(name: string) => boolean>,
  trace?: HostToolTraceRunner,
  stableCatalog = false,
): ProjectScopedRemoteToolCatalog {
  // The run cache owns a new array for every successful fetch, including
  // refreshes in the same scope. Never key by a source-supplied definition.
  const snapshots = stableCatalog && typeof cloneCatalog === "function"
    ? createPrivateWeakStore<readonly ToolDefinition[], ToolDefinition[]>()
    : undefined;

  function normalize(definitions: readonly ToolDefinition[]) {
    const operation = () => normalizeToolDefinitions(input.source.id, definitions);
    return trace ? trace("chat.normalizeRemoteCatalog", operation) : operation();
  }

  function validatedSnapshot(definitions: readonly ToolDefinition[]) {
    if (!snapshots) return normalize(definitions);
    if (!snapshots.get(definitions)) {
      // A host trace runner can retain its operation's result. Keep the
      // private snapshot inside the operation, including on the first read.
      const capture = () => {
        snapshots.set(definitions, normalizeToolDefinitions(input.source.id, definitions));
      };
      if (trace) trace("chat.normalizeRemoteCatalog", capture);
      else capture();
    }
    return snapshots.get(definitions)!;
  }

  function readCatalog(definitions: readonly ToolDefinition[], executionToolName?: string) {
    const snapshot = validatedSnapshot(definitions);
    if (!snapshots) return snapshot;
    const copy = () => {
      // Hosted API execution consumes one schema. Select it only after the
      // entire catalog has passed validation, and never expose the snapshot.
      const selected = executionToolName === undefined
        ? snapshot
        : filterPrivateArray(snapshot, ({ name }) => name === executionToolName);
      return copyNormalizedCatalog(selected);
    };
    return trace ? trace("chat.copyRemoteCatalog", copy) : copy();
  }

  async function listActiveToolDefinitions(
    context?: ToolExecutionContext,
    executionToolName?: string,
  ): Promise<ProjectScopedRemoteToolDefinitions> {
    const activeProjectId = resolveProjectScopedRemoteToolProjectId(
      context,
      resolveDefaultProjectId(input.defaultProjectId),
    );

    const sourceContext = withActiveProjectContext(context, activeProjectId);
    let toolDefinitions = filterProjectScopedRemoteToolDefinitions(
      readCatalog(await input.source.listTools(sourceContext), executionToolName),
      activeProjectId,
      input.projectScopedRemoteToolOptions,
    );
    // A custom filter can replace or retain schemas. Detach and validate its
    // output again. Selecting by name alone never hands out the snapshots.
    if (input.filterToolDefinitions) {
      toolDefinitions = normalize(
        await input.filterToolDefinitions({
          source: input.source,
          toolDefinitions,
          activeProjectId,
          context: sourceContext,
        }),
      );
    }
    if (resolveVisibility) {
      const visible = await resolveVisibility(activeProjectId, sourceContext);
      toolDefinitions = filterPrivateArray(toolDefinitions, ({ name }) => visible(name));
    }
    return { activeProjectId, toolDefinitions };
  }

  const allowed = ({ name }: { name: string }) =>
    isRemoteToolNameAllowed(name, input.allowedToolNames);
  async function listTools(context?: ToolExecutionContext) {
    const { toolDefinitions } = await listActiveToolDefinitions(context);
    return filterPrivateArray(toolDefinitions, allowed);
  }

  const catalog: ProjectScopedRemoteToolCatalog = {
    id: input.source.id,
    listActiveToolDefinitions,
    listTools,
    async prepareExecution(executionInput) {
      if (!isRemoteToolNameAllowed(executionInput.toolName, input.allowedToolNames)) {
        throw PERMISSION_DENIED.create({
          detail: `Tool "${executionInput.toolName}" is not allowed for this run`,
        });
      }

      // Public catalogs and custom filters need the full set of definitions.
      const load = () =>
        listActiveToolDefinitions(
          executionInput.context,
          snapshots && !input.filterToolDefinitions ? executionInput.toolName : undefined,
        );
      let { activeProjectId, toolDefinitions } = await load();
      const findToolDefinition = () =>
        toolDefinitions.find((definition) => definition.name === executionInput.toolName);
      let toolDefinition = findToolDefinition();
      if (!toolDefinition && input.refreshToolDefinitions?.() === true) {
        ({ activeProjectId, toolDefinitions } = await load());
        toolDefinition = findToolDefinition();
      }
      if (!toolDefinition) {
        throw PERMISSION_DENIED.create({
          detail:
            `Tool "${executionInput.toolName}" is not advertised by remote source "${input.source.id}"`,
        });
      }
      const givenInput = snapshotToolInput(executionInput.toolName, executionInput.toolInput);
      const hydratedInput = hydrateProjectScopedRemoteToolInput({
        toolDefinition,
        activeProjectId,
        toolInput: givenInput,
        projectScopedRemoteToolOptions: input.projectScopedRemoteToolOptions,
      });
      // Before the required-input check, which knows only the listed names. After hydration, so
      // a renamed project selector never replaces the active project.
      const toolInput = hasTrustedPlatformSource(input.source)
        ? listedPlatformToolInput(toolDefinition.name, hydratedInput, toolDefinition.parameters)
        : hydratedInput;
      validateRequiredToolInput({ toolDefinition, toolInput });
      const carryCovered = (before: Record<string, unknown>, after: Record<string, unknown>) => {
        carryCoveredToolCall(
          executionInput.context?.requestToolApproval,
          executionInput.toolName,
          before,
          after,
        );
      };
      // Only the run's own project, on a call that named none: any other project is asked about again.
      if (
        hydratedInput !== givenInput && !hasOwn(givenInput, "project_reference") &&
        executionInput.context?.projectId === activeProjectId
      ) carryCovered(givenInput, hydratedInput);
      // The same values under the names the platform lists.
      if (toolInput !== hydratedInput) carryCovered(hydratedInput, toolInput);

      return {
        activeProjectId,
        toolDefinitions,
        toolDefinition,
        toolInput,
        executeContext: withActiveProjectContext(executionInput.context, activeProjectId),
      };
    },
  };
  if (snapshots && resolveVisibility && !input.filterToolDefinitions) {
    // With an active project, scope filtering accepts every validated
    // definition. Only names are needed to apply visibility and the ceiling.
    registerProjectNameReader(catalog, async (context) => {
      const projectId = resolveProjectScopedRemoteToolProjectId(
        context,
        resolveDefaultProjectId(input.defaultProjectId),
      );
      const sourceContext = withActiveProjectContext(context, projectId);
      const definitions = await input.source.listTools(sourceContext);
      // The raw listing determines the profile operation's wire name. Its
      // response is independent of the synchronous schema validation.
      const visible = await resolveVisibility(projectId, sourceContext, () => {
        validatedSnapshot(definitions);
      });
      const snapshot = validatedSnapshot(definitions);
      const selectNames = () => mapPrivateArray(snapshot, ({ name }) => ({ name }));
      const names = trace ? trace("chat.listRemoteToolNames", selectNames) : selectNames();
      return filterPrivateArray(names, (tool) => visible(tool.name) && allowed(tool));
    });
  }

  return catalog;
}

/** List project-scoped remote tool names. */
export async function listProjectScopedRemoteToolNames(
  remoteSources: readonly RemoteToolSource[],
  options: ListProjectScopedRemoteToolNameOptions,
): Promise<string[]> {
  const remoteToolNames = new Set<string>();
  const sourceContext = withActiveProjectContext(options.context, options.projectId);

  for (let index = 0; index < remoteSources.length; index++) {
    const source = remoteSources[index];
    if (source === undefined) continue;
    // A projectless listing needs the schemas to determine project requirements.
    const readNames = projectNameReaders.get(source)?.();
    const toolDefinitions = readNames && sourceContext && normalizeProjectId(options.projectId) &&
        ownDescriptor(sourceContext, "projectId")?.value === options.projectId
      ? await readNames(sourceContext)
      : filterProjectScopedRemoteToolDefinitions(
        await source.listTools(sourceContext),
        options.projectId,
        options.projectScopedRemoteToolOptions,
      );
    for (const toolDefinition of toolDefinitions) {
      if (
        isToolAllowedBySourcePolicy(
          toolDefinition.name,
          options.sourceIntegrationPolicy ?? { schemaVersion: 1, mode: "unrestricted" },
          source,
        )
      ) remoteToolNames.add(toolDefinition.name);
    }
  }

  return [...remoteToolNames].sort(compareStrings);
}
