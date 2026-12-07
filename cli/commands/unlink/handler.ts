import type { ParsedArgs } from "#cli/shared/types";
import { parseArgsOrThrow } from "#cli/shared/args";
import { logInfo, logSuccess } from "#cli/utils";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";
import {
  parseUnlinkArgs,
  unlinkCommand,
  type UnlinkOptions,
  type UnlinkResult,
} from "./command.ts";

/** What to run once a directory has no project link. */
const UNLINKED_NEXT_STEP =
  "Run veryfront link <slug> to link an existing project, or veryfront push to create a new one.";

export async function handleUnlinkCommand(
  args: ParsedArgs,
  /** The command to run; tests replace it to check output without the files. */
  unlink: (options: UnlinkOptions) => Promise<UnlinkResult> = unlinkCommand,
): Promise<void> {
  const options = parseArgsOrThrow(parseUnlinkArgs, "unlink", args);
  const result = await unlink(options);

  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("unlink", result));
    return;
  }

  if (result.unlinked && result.projectSlug) {
    logSuccess(`Removed this directory's link to project ${result.projectSlug}`);
  } else if (result.unlinked) {
    logSuccess(`Removed this directory's unreadable project link (${result.linkFile}).`);
  } else {
    logInfo(`This directory has no project link (${result.linkFile}).`);
  }
  if (result.keptProjectSlug) {
    logInfo(
      `veryfront.json still names project ${result.keptProjectSlug}, so commands here keep ` +
        "using it and its push receipt was kept. Remove projectSlug from veryfront.json to " +
        "start over.",
    );
    return;
  }
  logInfo(UNLINKED_NEXT_STEP);
}
