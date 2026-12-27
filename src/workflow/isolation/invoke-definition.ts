/** Runs the project code that a workflow description refers to. */
import { INVALID_ARGUMENT, ORCHESTRATION_ERROR } from "#veryfront/errors";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { MAX_WORKFLOW_DEFINITION_DEPTH } from "../limits.ts";
import type { WorkflowDefinition } from "../types.ts";
import {
  type DescribedWorkflow,
  describeWorkflowDefinition,
  type DescribeWorkflowOptions,
  describeWorkflowSteps,
  type ProjectCallable,
} from "./describe-definition.ts";
import {
  type ContextWrites,
  decodeCallArguments,
  encodeProjectError,
  MAX_WORKFLOW_REFERENCE_CODE_UNITS,
  type StepListRecipe,
  toCallJson,
  WORKFLOW_CALL_PROTOCOL_VERSION,
  type WorkflowCallReply,
  type WorkflowCallRequest,
  type WorkflowSkeletonMessage,
} from "./protocol.ts";

const DEFAULT_MAX_CACHED_STEP_LISTS = 128;

export interface WorkflowInvokerOptions extends DescribeWorkflowOptions {
  /** Step lists kept for later calls. An evicted list is built again when it is needed. */
  maxCachedStepLists?: number;
}

function snapshotContext(context: Record<string, unknown>): Map<string, string | undefined> {
  return new Map(
    Object.keys(context).map((key) => [key, toCallJson(context[key], "Workflow context")]),
  );
}

/** Compare by top-level key, so a write to a nested value is found too. */
function contextWrites(
  before: ReadonlyMap<string, string | undefined>,
  context: Record<string, unknown>,
): string | undefined {
  const writes: ContextWrites = { set: [], delete: [] };
  const after = snapshotContext(context);
  // Tenant fields belong to the caller and were never sent.
  after.delete("_tenant");
  for (const [key, text] of after) {
    if (text !== undefined && text !== before.get(key)) writes.set.push([key, context[key]]);
  }
  for (const key of before.keys()) {
    if (after.get(key) === undefined) writes.delete.push(key);
  }
  return writes.set.length + writes.delete.length > 0
    ? toCallJson(writes, "Changes to the workflow context")
    : undefined;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

async function run(callable: ProjectCallable, args: unknown[]): Promise<Outcome> {
  try {
    const value = callable.run(args);
    // The wrapper keeps a promise that the caller must not await from being awaited here.
    return { ok: true, value: callable.mayBeAsync ? await value : value };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Answers calls to one described workflow definition. */
export class WorkflowInvoker {
  readonly #stepLists = new Map<string, Promise<DescribedWorkflow>>();

  private constructor(
    private readonly definition: DescribedWorkflow,
    private readonly options: WorkflowInvokerOptions,
  ) {}

  static async create(
    definition: WorkflowDefinition,
    options: WorkflowInvokerOptions = {},
  ): Promise<WorkflowInvoker> {
    return new WorkflowInvoker(await describeWorkflowDefinition(definition, options), options);
  }

  /** The description to send to the other side. */
  get description(): WorkflowSkeletonMessage {
    return this.definition.message;
  }

  /** Forget every built step list, as a new process would. */
  clearStepLists(): void {
    this.#stepLists.clear();
  }

  /**
   * Call one reference. Never rejects: a refused request and a result that cannot be sent are
   * reported as `unanswered`, apart from what the project code returned or threw.
   */
  async invoke(
    request: WorkflowCallRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkflowCallReply> {
    try {
      return await this.#answer(request, options.signal);
    } catch (error) {
      return { status: "unanswered", error: encodeProjectError(error) };
    }
  }

  async #answer(request: WorkflowCallRequest, signal?: AbortSignal): Promise<WorkflowCallReply> {
    if (
      request.version !== WORKFLOW_CALL_PROTOCOL_VERSION ||
      request.definitionSha256 !== this.description.sha256
    ) {
      throw INVALID_ARGUMENT.create({ detail: "The call is for another workflow description" });
    }
    const callable = await this.#resolve(request.ref, request.within);
    const { args, context } = decodeCallArguments(callable.call, request.args, signal);
    const before = context && snapshotContext(context);
    signal?.throwIfAborted();

    const outcome = await run(callable, args);
    const written = context && before && contextWrites(before, context);
    const writes = written === undefined ? {} : { contextWrites: written };
    if (!outcome.ok) {
      return { status: "threw", error: encodeProjectError(outcome.error), ...writes };
    }
    if (callable.returnsSteps) return await this.#stepsReply(request, outcome.value, writes);
    const value = toCallJson(outcome.value, "Result of a workflow function");
    return { status: "returned", ...(value === undefined ? {} : { value }), ...writes };
  }

  async #stepsReply(
    request: WorkflowCallRequest,
    steps: unknown,
    writes: { contextWrites?: string },
  ): Promise<WorkflowCallReply> {
    let described: DescribedWorkflow;
    try {
      described = await describeWorkflowSteps(steps, this.options);
    } catch (error) {
      // The project returned a list that no workflow can run, as if it ran in one process.
      return { status: "threw", error: encodeProjectError(error), ...writes };
    }
    const { skeleton, sha256 } = described.message;
    const { ref, within, args } = request;
    this.#remember(await this.#key({ ref, within, args, sha256 }), Promise.resolve(described));
    return { status: "returned", value: skeleton, stepListSha256: sha256, ...writes };
  }

  async #resolve(ref: string, within?: StepListRecipe, depth = 0): Promise<ProjectCallable> {
    if (depth > MAX_WORKFLOW_DEFINITION_DEPTH) {
      throw INVALID_ARGUMENT.create({ detail: "Step lists are nested too deeply" });
    }
    const { callables } = within ? await this.#stepList(within, depth) : this.definition;
    const callable = typeof ref === "string" && ref.length <= MAX_WORKFLOW_REFERENCE_CODE_UNITS
      ? callables.get(ref)
      : undefined;
    if (!callable) {
      throw INVALID_ARGUMENT.create({ detail: "The workflow description has no such reference" });
    }
    return callable;
  }

  async #stepList(recipe: StepListRecipe, depth: number): Promise<DescribedWorkflow> {
    const key = await this.#key(recipe);
    const known = this.#stepLists.get(key);
    const list = known ?? this.#build(recipe, depth);
    this.#remember(key, list);
    try {
      return await list;
    } catch (error) {
      if (this.#stepLists.get(key) === list) this.#stepLists.delete(key);
      throw error;
    }
  }

  async #build(recipe: StepListRecipe, depth: number): Promise<DescribedWorkflow> {
    const builder = await this.#resolve(recipe.ref, recipe.within, depth + 1);
    if (!builder.returnsSteps) {
      throw INVALID_ARGUMENT.create({ detail: "The reference does not build a step list" });
    }
    const outcome = await run(builder, decodeCallArguments(builder.call, recipe.args).args);
    if (!outcome.ok) throw outcome.error;
    const described = await describeWorkflowSteps(outcome.value, this.options);
    if (described.message.sha256 !== recipe.sha256) {
      throw ORCHESTRATION_ERROR.create({
        // Building again returns the same difference, so this must not look like a passing fault.
        status: 409,
        detail: "A steps function returned different steps for the same input and context",
      });
    }
    return described;
  }

  #key(recipe: StepListRecipe): Promise<string> {
    const { ref, within, args, sha256 } = recipe;
    return computeHash(JSON.stringify([ref, within ?? null, args, sha256]));
  }

  /** Keep the most recently used lists. */
  #remember(key: string, list: Promise<DescribedWorkflow>): void {
    this.#stepLists.delete(key);
    this.#stepLists.set(key, list);
    const limit = this.options.maxCachedStepLists ?? DEFAULT_MAX_CACHED_STEP_LISTS;
    if (this.#stepLists.size <= limit) return;
    const [oldest] = this.#stepLists.keys();
    if (oldest !== undefined) this.#stepLists.delete(oldest);
  }
}
