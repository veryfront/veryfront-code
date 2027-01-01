import { isInteractive as isStdinTerminal } from "#cli/process-lifecycle";
import type { ApiClient } from "#cli/shared/config";
import { cliLogger, confirmPrompt } from "#cli/utils";
import { API_CLIENT_ERROR, INVALID_ARGUMENT } from "veryfront/internal/errors";
import { createSuccessEnvelope, isJsonMode, outputJson } from "../../shared/json-output.ts";

export async function deleteStoredSchedule(
  client: ApiClient,
  schedulePath: string,
  options: {
    projectSlug: string;
    scheduleId: string;
    sourceTriggerId: string;
    yes: boolean;
  },
): Promise<void> {
  const { projectSlug, scheduleId, sourceTriggerId, yes } = options;
  if (!yes) {
    if (isJsonMode() || !isStdinTerminal()) {
      throw INVALID_ARGUMENT.create({ detail: "Pass --yes to confirm schedule deletion." });
    }
    const confirmed = await confirmPrompt(
      `Delete schedule "${sourceTriggerId}" on the main branch of "${projectSlug}"?`,
      false,
    );
    if (!confirmed) {
      cliLogger.info("Delete cancelled.");
      return;
    }
  }

  const result = await client.delete<{ ok: boolean }>(schedulePath);
  if (result?.ok !== true) {
    throw API_CLIENT_ERROR.create({
      detail:
        `Could not confirm deletion of schedule "${sourceTriggerId}". Run \`veryfront schedule list\` to check its status.`,
    });
  }
  if (isJsonMode()) {
    await outputJson(createSuccessEnvelope("schedule", {
      action: "delete",
      scheduleId,
      sourceTriggerId,
      status: "deleting",
    }));
    return;
  }
  cliLogger.info(`Deletion accepted. Schedule "${sourceTriggerId}" is being deleted.`);
}
