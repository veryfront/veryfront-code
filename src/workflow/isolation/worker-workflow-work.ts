/**
 * Workflow handler of a project worker: describes the workflows a project module exports, and
 * calls their functions.
 *
 * @module workflow/isolation/worker-workflow-work
 */
import { getAgent } from "#veryfront/agent/composition/index.ts";
import { enableWorkerProjectApis } from "#veryfront/agent/hosted/worker-project-apis.ts";
import { refuseHostModelsForAgents } from "#veryfront/agent/runtime/host-model-resolver.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { snapshotThrowableDiagnostic } from "#veryfront/errors/safe-diagnostics.ts";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import type { ProjectWorkHandler } from "#veryfront/security/sandbox/project-work-handler.ts";
import { extractWorkflowDefinition } from "../discovery/workflow-exports.ts";
import { WorkflowInvoker } from "./invoke-definition.ts";
import type { WorkflowCallRequest } from "./protocol.ts";
import {
  getWorkerWorkflowWorkInputSchema,
  type WorkerWorkflowModuleDescription,
} from "./worker-workflow-protocol.ts";

type ModuleExports = Readonly<Record<string, unknown>>;

// Project modules define schemas while they are evaluated. The worker loads this handler first,
// so the validator is there for them.
ensureBuiltinSchemaValidator();
enableWorkerProjectApis();
refuseHostModelsForAgents(
  "A function of a workflow in a project worker cannot call an agent directly. " +
    "Use a step with the agent",
);

// Captured before project code runs, which shares these globals.
const { entries: objectEntries, hasOwn } = Object;

/** One invoker for each export, so that calls find the step lists that earlier calls built. */
const invokers = new WeakMap<ModuleExports, Map<string, Promise<WorkflowInvoker>>>();

function describeModule(module: ModuleExports): WorkerWorkflowModuleDescription {
  const workflows: WorkerWorkflowModuleDescription["workflows"] = [];
  for (const [exportName, value] of objectEntries(module)) {
    try {
      const definition = extractWorkflowDefinition(value);
      if (definition) workflows.push({ exportName, id: definition.id });
    } catch (error) {
      workflows.push({ exportName, problem: snapshotThrowableDiagnostic(error) });
    }
  }
  return { workflows };
}

/**
 * The server finds agents by the id they declare. A generated id is new in each process. Two
 * modules that import one agent file each register an agent of their own under its id.
 */
function registeredAgentId(agent: Agent): string | undefined {
  const { id } = agent.config;
  return typeof id === "string" && getAgent(id) ? id : undefined;
}

function invokerOf(module: ModuleExports, exportName: string): Promise<WorkflowInvoker> {
  let created = invokers.get(module);
  if (!created) {
    created = new Map();
    invokers.set(module, created);
  }
  let invoker = created.get(exportName);
  if (!invoker) {
    const definition = hasOwn(module, exportName)
      ? extractWorkflowDefinition(module[exportName])
      : null;
    if (!definition) throw INVALID_ARGUMENT.create({ detail: "The module has no such workflow" });
    invoker = WorkflowInvoker.create(definition, { registeredAgentId });
    created.set(exportName, invoker);
  }
  return invoker;
}

/** Handle one workflow work request inside the project worker. */
export const runWorkerWorkflowWork: ProjectWorkHandler = async ({ module, input, signal }) => {
  const parsed = getWorkerWorkflowWorkInputSchema().safeParse(input);
  if (!parsed.success) throw INVALID_ARGUMENT.create({ detail: "Invalid workflow work request" });
  const work = parsed.data;
  if (work.op === "describe-module") return describeModule(module);
  const invoker = await invokerOf(module, work.exportName);
  if (work.op === "describe") return invoker.description;
  return await invoker.invoke(work.request as WorkflowCallRequest, { signal });
};
