import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { renderToString } from "react-dom/server";
import { renderAnswerPart } from "./message-body.tsx";

describe("renderAnswerPart", () => {
  it("labels steps only for multi-step replies", () => {
    const step = { type: "step" as const, stepIndex: 0, isComplete: true };
    assertEquals(renderAnswerPart(step, { stepCount: 1 }), null);
    const html = renderToString(renderAnswerPart(step, { stepCount: 2 }));
    assertStringIncludes(html, "Step");
    assertStringIncludes(html, ">1<");
  });
  it("provides a readable fallback for an unnamed file", () => {
    const html = renderToString(
      renderAnswerPart({
        type: "file",
        file: { type: "file", mediaType: "application/pdf", url: "https://example.test/file" },
      }, { stepCount: 1 }),
    );
    assertStringIncludes(html, "Attachment");
  });
});
