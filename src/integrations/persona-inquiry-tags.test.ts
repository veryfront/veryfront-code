import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const inquiryId = "inq_ABC123";
const persona = connectors.find((connector) => connector.name === "persona");

describe("Persona inquiry tags", () => {
  it("keeps inquiry tag permissions when the hosted catalog updates the approval note", () => {
    const notes = persona?.setupGuide?.notes ?? [];
    // The hosted Persona connector replaces this note to include account tag writes.
    const approval = notes.find((note) =>
      note.startsWith("Approve Inquiry and Decline Inquiry are marked as writes")
    );
    assert(approval);
    assert(!approval.includes("the other tools are read-only"));
    assert(
      notes.some((note) =>
        note !== approval && note.includes("inquiry tags") && note.includes("inquiry.write")
      ),
    );
  });

  for (
    const { id, action, tagName, tags } of [
      { id: "persona__add_inquiry_tag", action: "add-tag", tagName: "Review", tags: ["Review"] },
      { id: "persona__remove_inquiry_tag", action: "remove-tag", tagName: "Review", tags: [] },
      {
        id: "persona__set_inquiry_tags",
        action: "set-tags",
        tagName: ["Review", "Priority"],
        tags: ["Review", "Priority"],
      },
    ]
  ) {
    const meta = { "tag-name": tagName };
    const args = { inquiryId, meta };
    const payload = { data: { id: inquiryId, type: "inquiry", attributes: { tags } } };

    const execute = async (
      input: Record<string, unknown>,
      response: Response,
      expectedMeta = meta,
    ) => {
      const tool = persona?.tools.find((candidate) => candidate.id === id);
      assert(tool?.endpoint, `Missing Persona endpoint for ${id}`);
      assertEquals(tool.kind, "write");
      assertEquals(tool.requiresWrite, true);
      const definition = toolDefinition({ ...tool, id }, tool.endpoint, []);
      assertEquals(definition.annotations, { readOnlyHint: false });
      assertEquals(definition.parameters.required, ["inquiryId", "meta"]);

      return await executeLocalIntegrationEndpoint({
        connectorName: "persona",
        toolId: id,
        endpoint: tool.endpoint,
        args: input,
        authHeaders: {},
        allowedOrigin: "https://api.withpersona.com",
        transport: ({ url, init }) => {
          assertEquals(init.method, "POST");
          assertEquals(
            url.href,
            `https://api.withpersona.com/api/v1/inquiries/${inquiryId}/${action}`,
          );
          assertEquals(new Headers(init.headers).get("content-type"), "application/json");
          assertEquals(init.body, JSON.stringify({ meta: expectedMeta }));
          return Promise.resolve(response);
        },
      });
    };

    it(`${id} writes tag names and returns the updated inquiry`, async () => {
      assertEquals(await execute(args, Response.json(payload)), payload);
    });

    if (action === "set-tags") {
      it("sends an empty tag list to request removal of all inquiry tags", async () => {
        const empty = { "tag-name": [] };
        const cleared = { data: { id: inquiryId, type: "inquiry", attributes: { tags: [] } } };
        assertEquals(
          await execute({ inquiryId, meta: empty }, Response.json(cleared), empty),
          cleared,
        );
      });
    }

    it(`${id} rejects invalid inquiry IDs and malformed tag names`, async () => {
      await assertRejects(
        () => execute({ ...args, inquiryId: "itmpl_ABC123" }, Response.json(payload)),
        Error,
        '"inquiryId" does not match',
      );
      const invalid = Array.isArray(tagName) ? ["Review", ["Review", 42]] : [["Review"], ""];
      for (const value of invalid) {
        await assertRejects(
          () => execute({ inquiryId, meta: { "tag-name": value } }, Response.json(payload)),
          Error,
          '"meta" does not match its input schema',
        );
      }
    });

    it(`${id} surfaces a provider rejection without exposing the response body`, async () => {
      const response = Response.json({ errors: [{ detail: "private detail" }] }, { status: 422 });
      const error = await assertRejects(() => execute(args, response), Error, "HTTP status 422");
      assert(error instanceof Error);
      assert(!error.message.includes("private detail"));
    });
  }
});
