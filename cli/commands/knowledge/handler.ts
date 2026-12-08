import type { ParsedArgs } from "#cli/shared/types";
import { trustOperatorConfiguredVeryfrontApiOrigins } from "#cli/outbound-fetch";
import { knowledgeCommand } from "./command.ts";

export async function handleKnowledgeCommand(args: ParsedArgs): Promise<void> {
  // A local command: trust the shell-exported Veryfront API origin, such as a
  // staging API that resolves to a private address, before indexing calls it.
  trustOperatorConfiguredVeryfrontApiOrigins();
  await knowledgeCommand(args);
}
