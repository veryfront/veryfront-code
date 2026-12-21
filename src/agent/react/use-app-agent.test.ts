import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentMetadata } from "./use-agent-metadata.ts";
import { pickAppAgent } from "./use-app-agent.ts";

function agentMetadata(id: string, name: string): AgentMetadata {
  return { id, name, description: null, avatarUrl: null };
}

describe("agent/react/use-app-agent", () => {
  it("picks the app's only agent whatever its id", () => {
    const only = agentMetadata("house_sitter_helper", "House Sitter Helper");

    assertEquals(pickAppAgent([only]), only);
  });

  it("picks nothing when the app offers several and none is named", () => {
    // Several agents are a choice, not a resolution: a caller that wants one
    // offers the list rather than claiming whichever sorts first.
    const first = agentMetadata("book-club", "Book Club");
    const second = agentMetadata("house-sitter", "House Sitter");

    assertEquals(pickAppAgent([first, second]), null);
  });

  it("picks the named agent, and nothing for an id the app does not offer", () => {
    const first = agentMetadata("book-club", "Book Club");
    const second = agentMetadata("house-sitter", "House Sitter");

    assertEquals(pickAppAgent([first, second], "house-sitter"), second);
    assertEquals(pickAppAgent([first, second], "retriever"), null);
  });

  it("picks nothing when the app offers no agent", () => {
    assertEquals(pickAppAgent([]), null);
    assertEquals(pickAppAgent([], "book-club"), null);
  });
});
