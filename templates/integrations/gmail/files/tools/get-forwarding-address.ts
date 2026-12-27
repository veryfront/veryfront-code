import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { createGmailClient } from "../lib/gmail-client.ts";
import { resolveUserId } from "../lib/context.ts";

export default tool({
  id: "gmail-get-forwarding-address",
  description: "Get a Gmail forwarding address and verification status.",
  inputSchema: defineSchema((v) => v.object({
    forwardingEmail: v.string().email().describe("Forwarding email address"),
  }))(),
  execute: async ({ forwardingEmail }, context) => {
    const userId = resolveUserId(context);

    try {
      const gmail = createGmailClient(userId);
      return await gmail.getForwardingAddress(forwardingEmail);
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
