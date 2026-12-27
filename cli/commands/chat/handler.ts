import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { createArgParser, parseArgsOrThrow } from "#cli/shared/args";
import type { ParsedArgs } from "#cli/shared/types";

const getChatArgsSchema = defineSchema((v) =>
  v.object({
    agent: v.string().optional(),
    message: v.string().optional(),
    model: v.string().optional(),
    maxOutputTokens: v.number().int().positive().optional(),
    timeout: v.number().min(0).optional(),
    projectDir: v.string().optional(),
    debug: v.boolean().default(false),
  })
);

const ChatArgsSchema = lazySchema(getChatArgsSchema);

export type ChatArgs = InferSchema<ReturnType<typeof getChatArgsSchema>>;

export const parseChatArgs = createArgParser(ChatArgsSchema, {
  agent: { keys: ["agent"], type: "string", positional: 0 },
  message: { keys: ["message"], type: "string", positional: 1 },
  model: { keys: ["model"], type: "string" },
  maxOutputTokens: { keys: ["max-output-tokens"], type: "number" },
  timeout: { keys: ["timeout"], type: "number" },
  projectDir: { keys: ["project-dir", "dir"], type: "string" },
  debug: { keys: ["debug"], type: "boolean" },
});

export async function handleChatCommand(args: ParsedArgs): Promise<void> {
  const opts = parseArgsOrThrow(parseChatArgs, "chat", args);
  const { chatCommand } = await import("./command.ts");
  await chatCommand(opts);
}
