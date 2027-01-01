import type { ParsedArgs } from "#cli/shared/types";
import { parseArgsOrThrow } from "#cli/shared/args";
import { logInfo, logSuccess } from "#cli/utils";
import { sanitizeTerminalDiagnosticText } from "veryfront/internal/errors";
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

/** One line of `veryfront unlink` terminal output. */
export interface UnlinkMessage {
  level: "success" | "info";
  text: string;
}

/** What to change so `source` (a file or an environment variable) names no project. */
function keptReferenceRemedy(source: string): string {
  return /^[A-Z][A-Z0-9_]*$/.test(source) ? `Unset ${source}` : `Remove projectSlug from ${source}`;
}

/**
 * The terminal lines for an unlink. Slugs and sources come from files in the
 * directory and the environment, so each is stripped of terminal control
 * sequences before it is printed.
 */
export function describeUnlinkResult(result: UnlinkResult): UnlinkMessage[] {
  const safe = sanitizeTerminalDiagnosticText;
  const messages: UnlinkMessage[] = [];
  if (result.unlinked && result.projectSlug) {
    messages.push({
      level: "success",
      text: `Removed this directory's link to project ${safe(result.projectSlug)}`,
    });
  } else if (result.unlinked) {
    messages.push({
      level: "success",
      text: `Removed this directory's unreadable project link (${safe(result.linkFile)}).`,
    });
  } else {
    messages.push({
      level: "info",
      text: `This directory has no project link (${safe(result.linkFile)}).`,
    });
  }
  if (result.keptProjectSlug) {
    const source = safe(result.keptProjectSource ?? "veryfront.json");
    messages.push({
      level: "info",
      text: `${source} still names project ${safe(result.keptProjectSlug)}, so commands here ` +
        `keep using it and its push receipt was kept. ${keptReferenceRemedy(source)} to ` +
        "start over.",
    });
    return messages;
  }
  messages.push({ level: "info", text: UNLINKED_NEXT_STEP });
  return messages;
}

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

  for (const message of describeUnlinkResult(result)) {
    if (message.level === "success") logSuccess(message.text);
    else logInfo(message.text);
  }
}
