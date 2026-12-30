"use client";

import { Chat, useAppAgent } from "veryfront/chat";
import { Head } from "veryfront/head";
import { MarkdownRendererProvider } from "veryfront/markdown";
import { MarkdownRenderer } from "./markdown-renderer.tsx";

export default function ChatPage(): React.JSX.Element {
  // Keep the tab and chat in sync when you rename the agent in `agents/`.
  const { agent, isLoading } = useAppAgent();

  return (
    <MarkdownRendererProvider renderer={MarkdownRenderer}>
      <Head>
        <title>{agent?.name ?? "Chat"}</title>
      </Head>
      {isLoading ? <Chat.Skeleton className="block h-screen" /> : (
        <Chat
          className="h-screen"
          agentId={agent?.id}
          placeholder={agent ? `Ask ${agent.name}…` : undefined}
        />
      )}
    </MarkdownRendererProvider>
  );
}
