import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { createGmailClient } from "../lib/gmail-client.ts";
import { resolveUserId } from "../lib/context.ts";

const getFilterInput = defineSchema((v) =>
  v.object({
    criteria: v.object({
      from: v.string().min(1).optional(),
      to: v.string().min(1).optional(),
      subject: v.string().min(1).optional(),
      query: v.string().min(1).optional(),
      negatedQuery: v.string().min(1).optional(),
      hasAttachment: v.boolean().optional(),
      excludeChats: v.boolean().optional(),
      size: v.number().int().min(0).optional(),
      sizeComparison: v.enum(["larger", "smaller"]).optional(),
    }).strict().refine((value) => Object.keys(value).length > 0, "Provide filter criteria"),
    action: v.object({
      addLabelIds: v.array(v.string().min(1)).min(1).optional(),
      removeLabelIds: v.array(v.string().min(1)).min(1).optional(),
    }).strict().refine(
      (value) => Boolean(value.addLabelIds || value.removeLabelIds),
      "Provide a label action",
    ),
  })
);

export default tool({
  id: "gmail-create-filter",
  description: "Apply or remove labels on matching incoming mail. Remove INBOX to archive.",
  inputSchema: getFilterInput(),
  execute: async (input, context) => {
    const userId = resolveUserId(context);

    try {
      const gmail = createGmailClient(userId);
      return { success: true, filter: await gmail.createFilter(input) };
    } catch (error) {
      if (error instanceof Error && error.message.includes("not connected")) {
        return {
          error: "Gmail not connected. Please connect your Gmail account.",
          connectUrl: "/api/auth/gmail",
        };
      }
      throw error;
    }
  },
});
