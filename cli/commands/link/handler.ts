import type { ParsedArgs } from "#cli/shared/types";
import { parseArgsOrThrow } from "#cli/shared/args";
import { logInfo, logSuccess } from "#cli/utils";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";
import { describeRelinkNextStep } from "../../shared/project-relink.ts";
import { linkCommand, type LinkOptions, type LinkResult, parseLinkArgs } from "./command.ts";

export async function handleLinkCommand(
  args: ParsedArgs,
  /** The command to run; tests replace it to check output without the API or files. */
  link: (options: LinkOptions) => Promise<LinkResult> = linkCommand,
): Promise<void> {
  const options = parseArgsOrThrow(parseLinkArgs, "link", args);
  const result = await link(options);

  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("link", result));
    return;
  }

  logSuccess(`Linked this directory to project ${result.projectSlug}`);
  logInfo(describeRelinkNextStep(result.projectSlug));
}
