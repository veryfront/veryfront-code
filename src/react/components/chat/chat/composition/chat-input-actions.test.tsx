import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { ChatInput } from "./chat-composer.tsx";

it("offers exactly one of voice, send and stop according to the current draft and stream", () => {
  function actions(input: string, isLoading = false) {
    const tree: DocumentFragment = JSDOM.fragment(renderToString(
      <ChatInput.Root
        input={input}
        onChange={() => {}}
        onSubmit={() => {}}
        isLoading={isLoading}
        onVoice={() => {}}
        isListening
        stop={() => {}}
      >
        <ChatInput.Voice />
        <ChatInput.Submit />
      </ChatInput.Root>,
    ));
    return Array.from(
      tree.querySelectorAll("button"),
      (button) => [
        button.getAttribute("aria-label"),
        button.getAttribute("aria-pressed"),
        button.type,
      ],
    );
  }
  assertEquals(actions("  "), [["Voice input", "true", "button"]]);
  assertEquals(actions("Hello"), [["Send", null, "button"]]);
  assertEquals(actions("Hello", true), [["Stop", null, "button"]]);
});

it("only includes the native attachment picker with an upload handler and forwards accepted types", () => {
  function picker(enabled: boolean) {
    const tree: DocumentFragment = JSDOM.fragment(renderToString(
      <ChatInput.Root
        input=""
        onChange={() => {}}
        onAttach={enabled ? () => {} : undefined}
        attachAccept="image/png,image/jpeg"
      >
        <ChatInput.Attach />
      </ChatInput.Root>,
    ));
    return tree.querySelector<HTMLInputElement>('input[type="file"]');
  }
  assertEquals(picker(false), null);
  const input = picker(true)!;
  assertEquals(input.multiple, true);
  assertEquals(input.accept, "image/png,image/jpeg");
});
