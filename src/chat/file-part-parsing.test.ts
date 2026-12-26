import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { attachmentTokenEstimate, getFilePart } from "./file-part-parsing.ts";

Deno.test("file parsing keeps measured token counts including zero", () => {
  const part = { type: "file" as const, mediaType: "application/pdf", url: "https://e.test/a.pdf" };
  for (const estimatedTokens of [0, 100_001]) {
    assertEquals(getFilePart({ ...part, estimatedTokens }), {
      ...part,
      data: part.url,
      estimatedTokens,
    });
  }
});

Deno.test("attachment estimates ignore invalid counts and inherited fields", () => {
  for (const estimatedTokens of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "100001", null]) {
    assertEquals(attachmentTokenEstimate({ estimatedTokens }), {});
  }
  assertEquals(attachmentTokenEstimate(Object.create({ estimatedTokens: 100_001 })), {});
});
