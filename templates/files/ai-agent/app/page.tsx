"use client";

import { Chat, useAppAgent } from "veryfront/chat";
import { Head } from "veryfront/head";
import { MarkdownRendererProvider } from "veryfront/markdown";
import { MarkdownRenderer } from "./markdown-renderer.tsx";

export default function ChatPage(): React.JSX.Element {
  // The page names no agent id: `useAppAgent()` and the chat both resolve the
  // agent this project defines in `agents/`, so the tab and the chat follow
  // the agent you build there, whatever its id.
  const { agent } = useAppAgent();

  return (
    <MarkdownRendererProvider renderer={MarkdownRenderer}>
      <Head>
        <title>{agent?.name ?? "Chat"}</title>
      </Head>
      <Chat className="h-screen" />
    </MarkdownRendererProvider>
  );
}
