import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseProjectRenderStages } from "./project-render-stage.ts";

const stages = (value?: string) => Object.fromEntries(parseProjectRenderStages(value));

describe("rendering/project-render-stage", () => {
  it("chooses no project by default", () => {
    assertEquals(stages(), {});
    assertEquals(stages(""), {});
    assertEquals(stages(" , :check"), {});
  });

  it("reads each project's stage", () => {
    assertEquals(stages("a:check, b : trial,c:enforced"), {
      a: "check",
      b: "trial",
      c: "enforced",
    });
  });

  it("does not choose a project whose stage is missing, unknown or given twice", () => {
    assertEquals(stages("a,b:,c:CHECK,d:later,e:check:more,f:check,f:check"), {});
  });
});
