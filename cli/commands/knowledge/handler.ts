import type { ParsedArgs } from "#cli/shared/types";
import { trustOperatorConfiguredVeryfrontApiOrigins } from "#cli/outbound-fetch";
import { knowledgeCommand } from "./command.ts";

export async function handleKnowledgeCommand(args: ParsedArgs): Promise<void> {
  // A local command: trust the shell-exported Veryfront API origin, such as a
  // staging API that resolves to a private address, before project code loads.
  // The hosted ingest executor calls the ingest functions directly and never
  // reaches this entry, so it keeps the private-address block.
  trustOperatorConfiguredVeryfrontApiOrigins();
  await knowledgeCommand(args);
}
