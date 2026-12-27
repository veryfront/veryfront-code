import { INVALID_ARGUMENT } from "#veryfront/errors";
import type { WorkflowDefinition, WorkflowNode, WorkflowNodeConfig } from "../types.ts";
import { wrapProjectFunction } from "../executor/project-callback.ts";

const numberIsSafeInteger = Number.isSafeInteger;
const reflectApply = Reflect.apply;
const stringTrim = String.prototype.trim;
const outputValidationContextView = Symbol("workflowOutputValidationContextView");

type NamespacedWorkflowDefinition = WorkflowDefinition & {
  [outputValidationContextView]?: (context: Record<string, unknown>) => Record<string, unknown>;
};

export function isCanonicalNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    reflectApply(stringTrim, value, []) === value;
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return numberIsSafeInteger(value) && (value as number) > 0;
}

/** Validate that a node ID is a canonical non-empty string. */
export function validateNodeId(id: string): void {
  if (!isCanonicalNonEmptyString(id)) {
    throw INVALID_ARGUMENT.create({ detail: "Node ID must be a canonical non-empty string" });
  }
}

/** Reject identifiers that WHATWG URLs normalize as path navigation. */
export function validateWorkflowPathSegment(id: string, label: string): void {
  if (id === "." || id === "..") {
    throw INVALID_ARGUMENT.create({ detail: `${label} must not be a dot-only URL path segment` });
  }
}

/**
 * Canonical run ids the Veryfront control plane mints: a bare run UUID, or the
 * legacy `run_` + a UUID (#3131). The control plane starts a project workflow
 * under that id, and decisions for it must go through
 * `POST /runs/{run_id}/resume` so the canonical run moves with them (#2102).
 * The shapes are reserved: ids this runtime generates (`run_` + 12 characters)
 * never match, and `start` refuses a caller-chosen id of either shape unless
 * the start carries `CONTROL_PLANE_OWNED_START`.
 */
const CONTROL_PLANE_RUN_ID =
  /^(?:run_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Start option marking the control plane's own dispatch. Internal: this module
 * is not a package export, so application code cannot set it.
 */
export const CONTROL_PLANE_OWNED_START: unique symbol = Symbol(
  "veryfront.workflow.controlPlaneOwnedStart",
);

/** Internal entry point for a signed decision on account selectors resolved by the control plane. */
export const CONTROL_PLANE_DECISION: unique symbol = Symbol(
  "veryfront.workflow.controlPlaneDecision",
);

export function isControlPlaneWorkflowRunId(runId: string): boolean {
  return CONTROL_PLANE_RUN_ID.test(runId);
}

/** Namespace child IDs and every dependency reference into the same graph. */
export function namespaceWorkflowNodes(
  prefix: string,
  nodes: WorkflowNode[],
): WorkflowNode[] {
  return rebaseWorkflowNodes("", prefix, nodes);
}

/** Restore child IDs from one known namespace for an in-flight legacy graph. */
export function removeWorkflowNodeNamespace(
  prefix: string,
  nodes: WorkflowNode[],
): WorkflowNode[] {
  return rebaseWorkflowNodes(prefix, "", nodes);
}

/** Collect statically visible node IDs from a graph and its composite descendants. */
export function collectWorkflowNodeIds(nodes: WorkflowNode[]): Set<string> {
  const ids = new Set<string>();
  const visit = (node: WorkflowNode): void => {
    ids.add(node.id);
    switch (node.config.type) {
      case "parallel":
        node.config.nodes.forEach(visit);
        break;
      case "branch":
        node.config.then.forEach(visit);
        node.config.else?.forEach(visit);
        break;
      case "loop":
        if (Array.isArray(node.config.steps)) node.config.steps.forEach(visit);
        break;
      case "subWorkflow":
        if (
          typeof node.config.workflow !== "string" &&
          Array.isArray(node.config.workflow.steps)
        ) {
          node.config.workflow.steps.forEach(visit);
        }
        break;
    }
  };
  nodes.forEach(visit);
  return ids;
}

function rebaseWorkflowNodes(
  oldPrefix: string,
  newPrefix: string,
  nodes: WorkflowNode[],
  kept?: Set<string>,
): WorkflowNode[] {
  const rebaseId = (id: string): string => {
    if (newPrefix && id.startsWith(newPrefix)) return id;
    if (oldPrefix && id.startsWith(oldPrefix)) {
      return `${newPrefix}${id.slice(oldPrefix.length)}`;
    }
    return `${newPrefix}${id}`;
  };

  return nodes.map((node) => {
    const oldId = node.id;
    const newId = rebaseId(oldId);
    if (newId === oldId) kept?.add(oldId);

    return {
      ...node,
      id: newId,
      config: rebaseCompositeDescendants(node.config, oldId, newId, oldPrefix, newPrefix, kept),
      ...(node.dependsOn === undefined
        ? {}
        : { dependsOn: node.dependsOn.map((dependency) => rebaseId(dependency)) }),
    };
  });
}

export function rebaseCompositeDescendants(
  config: WorkflowNodeConfig,
  oldId: string,
  newId: string,
  oldPrefix = `${oldId}/`,
  newPrefix = `${newId}/`,
  kept?: Set<string>,
): WorkflowNodeConfig {
  switch (config.type) {
    case "parallel":
      return {
        ...config,
        nodes: rebaseWorkflowNodes(`${oldId}/`, `${newId}/`, config.nodes, kept),
      };
    case "branch":
      return {
        ...config,
        then: rebaseWorkflowNodes(
          `${oldId}/then/`,
          `${newId}/then/`,
          config.then,
          kept,
        ),
        else: config.else === undefined ? undefined : rebaseWorkflowNodes(
          `${oldId}/else/`,
          `${newId}/else/`,
          config.else,
          kept,
        ),
      };
    case "loop":
      return Array.isArray(config.steps)
        ? {
          ...config,
          steps: rebaseWorkflowNodes(`${oldId}/`, `${newId}/`, config.steps, kept),
        }
        : config;
    case "subWorkflow":
      return typeof config.workflow === "string" ? config : {
        ...config,
        workflow: rebaseWorkflowDefinition(oldPrefix, newPrefix, config.workflow),
      };
    default:
      return config;
  }
}

export function namespaceWorkflowDefinition(
  prefix: string,
  definition: WorkflowDefinition,
): WorkflowDefinition {
  return rebaseWorkflowDefinition("", prefix, definition);
}

function rebaseWorkflowDefinition(
  oldPrefix: string,
  newPrefix: string,
  definition: WorkflowDefinition,
): WorkflowDefinition {
  const { steps, output } = definition;
  const inheritedOutputValidationContextView = (definition as NamespacedWorkflowDefinition)[
    outputValidationContextView
  ];
  // Declared ids the rebase left unchanged (already carrying the new prefix).
  const kept = new Set<string>();
  const rebased: NamespacedWorkflowDefinition = {
    ...definition,
    steps: Array.isArray(steps)
      ? rebaseWorkflowNodes(oldPrefix, newPrefix, steps, kept)
      : wrapProjectFunction(steps, {
        result: (nodes) => rebaseWorkflowNodes(oldPrefix, newPrefix, nodes, kept),
      }),
    // The output selector reads the step ids the definition declares, so hand
    // it the context keyed by those ids rather than the rebased ones.
    ...(output === undefined ? {} : {
      output: wrapProjectFunction(output, {
        args: (context) => [rebaseContextKeys(newPrefix, oldPrefix, context, kept)],
      }),
    }),
    [outputValidationContextView]: (context: Record<string, unknown>) => {
      const rebasedContext = rebaseContextKeys(newPrefix, oldPrefix, context, kept);
      return inheritedOutputValidationContextView?.(rebasedContext) ?? rebasedContext;
    },
  };
  return rebased;
}

/** Present a namespaced workflow context under the step ids its schema declares. */
export function workflowOutputValidationContext(
  definition: WorkflowDefinition,
  context: Record<string, unknown>,
): Record<string, unknown> {
  const view = (definition as NamespacedWorkflowDefinition)[outputValidationContextView];
  return view?.(context) ?? context;
}

function rebaseContextKeys<T extends Record<string, unknown>>(
  fromPrefix: string,
  toPrefix: string,
  context: T,
  kept: ReadonlySet<string>,
): T {
  const isKept = (key: string): boolean => {
    for (const id of kept) {
      if (key === id || key.startsWith(`${id}/`)) return true;
    }
    return false;
  };
  return Object.fromEntries(
    Object.entries(context).map(([key, value]) => [
      key.startsWith(fromPrefix) && !isKept(key)
        ? `${toPrefix}${key.slice(fromPrefix.length)}`
        : key,
      value,
    ]),
  ) as T;
}
