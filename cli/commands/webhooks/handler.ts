import { withProjectSourceContext } from "#cli/shared/project-source-context";
import type { ParsedArgs } from "#cli/shared/types";
import type { WebhookDefinition } from "veryfront/webhook";
import { discoverWebhooks } from "../../../src/webhook/discovery.ts";
import { outputTriggerList } from "../trigger-utils.ts";

function formatWebhook(webhook: WebhookDefinition): string {
  return `${webhook.id} -> ${webhook.target.kind}:${webhook.target.id}`;
}

export async function handleWebhooksCommand(
  _args: ParsedArgs,
  projectDir: string = Deno.cwd(),
): Promise<void> {
  // This command only lists local definitions and makes no Cloud request, so
  // an expired login must not stop it.
  await withProjectSourceContext(projectDir, async ({ adapter, config }) => {
    const result = await discoverWebhooks({
      projectDir,
      adapter,
      config,
      allowHostProjectCodeExecution: true,
    });
    await outputTriggerList({
      command: "webhooks",
      items: result.items,
      errors: result.errors,
      formatItem: formatWebhook,
    });
  }, { checkLinkedLogin: false });
}
