/**
 * Calls the approval function of a tool, in the project worker.
 *
 * @module agent/hosted/worker-agent-approval-work
 */

import { getErrorMessage, INVALID_ARGUMENT } from "#veryfront/errors";
import { isPerCallToolApprovalPolicy } from "#veryfront/tool/approval.ts";
import { provideParsedToolInput, readSelfParsingExecute } from "#veryfront/tool/factory.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import { NotJsonError, toJson } from "./worker-agent-json.ts";
import type { WorkerAgentWorkInput } from "./worker-agent-work-protocol.ts";

type ApprovalRequest = Extract<WorkerAgentWorkInput, { op: "decide-approval" }>["request"];

// Captured before project code runs, which shares these globals.
const { parse: parseJson, stringify } = JSON;
const { isArray } = Array;

function readContract(tool: Tool) {
  const contract = isPerCallToolApprovalPolicy(tool.approval)
    ? readSelfParsingExecute(tool.execute)
    : undefined;
  const { parse, decideApproval } = contract ?? {};
  return parse && decideApproval ? { parse, decideApproval } : undefined;
}

/** Whether the tool asks a function about each call, which `decideWorkerToolApproval` can call. */
export function hasCallableApproval(tool: Tool): boolean {
  return readContract(tool) !== undefined;
}

/** What the function answers about one call. As in one process, it only sees input the tool takes. */
export async function decideWorkerToolApproval(
  tool: Tool,
  request: ApprovalRequest,
  signal: AbortSignal,
) {
  const contract = readContract(tool);
  if (!contract) throw INVALID_ARGUMENT.create({ detail: "The tool has no approval function" });
  const { input } = request;
  if (input === null || typeof input !== "object" || isArray(input)) {
    throw INVALID_ARGUMENT.create({ detail: "The input of a tool call is not an object" });
  }
  try {
    // A copy: a schema that changes its input does not change what the function decides about.
    contract.parse(parseJson(stringify(input)));
  } catch (error) {
    return { invalidInput: getErrorMessage(error) };
  }
  const answer: unknown = await contract.decideApproval(
    {
      ...request,
      ...signalFields(signal),
    } as Parameters<typeof contract.decideApproval>[0],
  );
  if (answer === undefined) return {};
  try {
    return { answer: toJson(answer) };
  } catch (error) {
    if (!(error instanceof NotJsonError)) throw error;
    return {};
  }
}

/** Run a call that the function was already asked about, without asking it again. */
export async function callDecidedTool(
  tool: Tool,
  input: unknown,
  context: ToolExecutionContext,
): Promise<unknown> {
  const contract = readContract(tool);
  // A tool that now asks in another way does so itself, and the server has no answer for it.
  if (contract) provideParsedToolInput(tool, input, contract.parse(input), { kind: "run" });
  return await tool.execute(input, context);
}
