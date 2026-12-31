import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { agentAvatarUrlForRunEvent } from "./agent-avatar-url.ts";

describe("agentAvatarUrlForRunEvent", () => {
  it("keeps an absolute web URL as it is", () => {
    const generated = `https://api.example.com/projects/demo-project/uploads/${
      encodeURIComponent("assets/agents/support/avatar-0123456789abcdef01234567.svg")
    }`;

    assertEquals(agentAvatarUrlForRunEvent(generated), generated);
    assertEquals(
      agentAvatarUrlForRunEvent("http://localhost:3000/a.png"),
      "http://localhost:3000/a.png",
    );
  });

  it("leaves out a value that is not an absolute web URL", () => {
    for (const value of [undefined, "", "/avatar.svg", "data:image/svg+xml,x", "not a url"]) {
      assertEquals(agentAvatarUrlForRunEvent(value), undefined);
    }
  });
});
