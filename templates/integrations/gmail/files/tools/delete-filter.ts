import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { createGmailClient } from "../lib/gmail-client.ts";
import { resolveUserId } from "../lib/context.ts";

export default tool({
  id: "gmail-delete-filter",
  description: "Delete a Gmail filter.",
  inputSchema: defineSchema((v) => v.object({
    filterId: v.string().regex(/^[A-Za-z0-9_-]+$/).describe("Gmail filter ID"),
  }))(),
  execute: async ({ filterId }, context) => {
    const userId = resolveUserId(context);

    try {
      const gmail = createGmailClient(userId);
      await gmail.deleteFilter(filterId);

      return {
        success: true,
        filterId,
        message: "Filter deleted.",
      };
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
