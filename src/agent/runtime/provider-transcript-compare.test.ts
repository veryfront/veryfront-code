import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Message } from "../types.ts";
import { attachProviderMetadata, markProviderReplayDelivered } from "./provider-metadata.ts";
import {
  providerTranscriptIsOrderedSubset,
  providerTranscriptsEqual,
} from "./provider-transcript-compare.ts";

const text = (role: "user" | "assistant", value: string): Message =>
  ({ id: value, role, parts: [{ type: "text", text: value }] }) as Message;

describe("provider transcript comparison", () => {
  it("treats structurally equal transcripts as equal", () => {
    assertEquals(providerTranscriptsEqual([text("user", "a")], [text("user", "a")]), true);
  });

  it("rejects differing length, role and part content", () => {
    assertEquals(providerTranscriptsEqual([text("user", "a")], []), false);
    assertEquals(providerTranscriptsEqual([text("user", "a")], [text("assistant", "a")]), false);
    assertEquals(providerTranscriptsEqual([text("user", "a")], [text("user", "b")]), false);
  });

  it("compares cyclic parts without recursing forever", () => {
    const cyclic = () => {
      const part: Record<string, unknown> = { type: "text", text: "a" };
      part.self = part;
      return { id: "c", role: "user", parts: [part] } as unknown as Message;
    };
    assertEquals(providerTranscriptsEqual([cyclic()], [cyclic()]), true);
  });

  it("distinguishes attached provider metadata and replay delivery", () => {
    const plain = text("assistant", "a");
    const withMetadata = attachProviderMetadata(text("assistant", "a"), { openai: { id: "1" } });
    const delivered = markProviderReplayDelivered(text("assistant", "a"));
    assertEquals(providerTranscriptsEqual([plain], [withMetadata]), false);
    assertEquals(providerTranscriptsEqual([plain], [delivered]), false);
  });

  it("accepts an ordered subset and rejects a reordered or missing one", () => {
    const [a, b, c] = [text("user", "a"), text("assistant", "b"), text("user", "c")];
    assertEquals(providerTranscriptIsOrderedSubset([a, c], [a, b, c]), true);
    assertEquals(providerTranscriptIsOrderedSubset([], [a]), true);
    assertEquals(providerTranscriptIsOrderedSubset([c, a], [a, b, c]), false);
    assertEquals(providerTranscriptIsOrderedSubset([b], [a, c]), false);
  });
});
