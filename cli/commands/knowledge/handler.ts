import type { ParsedArgs } from "#cli/shared/types";
import { trustOperatorConfiguredVeryfrontApiOrigins } from "#cli/outbound-fetch";
import { knowledgeCommand } from "./command.ts";

export interface KnowledgeHandlerDeps {
  trustOperatorOrigins: () => void;
  runKnowledgeCommand: (args: ParsedArgs) => Promise<void>;
}

const defaultDeps: KnowledgeHandlerDeps = {
  trustOperatorOrigins: trustOperatorConfiguredVeryfrontApiOrigins,
  runKnowledgeCommand: knowledgeCommand,
};

export async function handleKnowledgeCommand(
  args: ParsedArgs,
  deps: KnowledgeHandlerDeps = defaultDeps,
): Promise<void> {
  // A local command: trust the shell-exported Veryfront API origin, such as a
  // staging API that resolves to a private address, before indexing calls it.
  deps.trustOperatorOrigins();
  await deps.runKnowledgeCommand(args);
}
