import type { AgentMetadata } from "#veryfront/agent/react/use-agent-metadata.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { renderToString } from "react-dom/server";
import { type ChatPresentation, useChatPresentation } from "./use-chat-presentation.tsx";

const agent: AgentMetadata = {
  id: "guide",
  name: "Guide",
  avatarUrl: "/guide.png",
  description: "Trip planner",
  suggestions: {
    suggestions: [{ type: "prompt", id: "missing" }, {
      type: "prompt",
      title: "Start",
      prompt: "Plan a trip",
    }],
  },
};
function presentation(
  metadata: AgentMetadata | null,
  overrides: Parameters<typeof useChatPresentation>[1],
) {
  let result!: ChatPresentation;
  function Probe() {
    result = useChatPresentation(metadata, overrides);
    return null;
  }
  renderToString(<Probe />);
  return result;
}
describe("useChatPresentation", () => {
  it("keeps the full prompt behind its short label and drops unresolved references", () => {
    const result = presentation(agent, {});
    assertEquals(result.suggestions, [{ label: "Start", prompt: "Plan a trip" }]);
    assertEquals(result.emptyState?.title, "Guide");
  });
  it("respects explicitly empty suggestions and merges partial identity overrides", () => {
    const result = presentation(agent, {
      agent: { name: "Host" },
      suggestions: [],
      emptyState: { title: "Welcome" },
    });
    assertEquals(result.suggestions, []);
    assertEquals(result.emptyState, { title: "Welcome" });
    assertEquals(result.agent, {
      name: "Host",
      avatarUrl: "/guide.png",
      description: "Trip planner",
    });
  });
  it("leaves unresolved defaults absent", () => {
    assertEquals(presentation(null, {}), {
      suggestions: undefined,
      agent: undefined,
      emptyState: undefined,
    });
  });
});
