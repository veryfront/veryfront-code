import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { createDocsClient } from "../lib/docs-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "docs-google-trash-document",
  description:
    "Move a Google Docs document to the trash. Works on documents created through this connection.",
  inputSchema: defineSchema((v) =>
    v.object({
      documentId: v.string().describe("The Google Docs document ID"),
    })
  )(),
  execute({ documentId }, context) {
    const userId = requireUserIdFromContext(context);
    return createDocsClient(userId).trashDocument(documentId);
  },
});
