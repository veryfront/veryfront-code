import * as React from "react";
import type { UseChatResult } from "#veryfront/agent/react";
import { defaultChatTheme, mergeThemes } from "../theme.ts";
import { ChatRoot } from "./composition/chat-root.tsx";
import { ChatInput } from "./composition/chat-composer.tsx";
import { ChatMessageList } from "./composition/chat-message-list.tsx";
import { ErrorBanner } from "./composition/error-banner.tsx";
import { ConversationScrollButton } from "./components/empty-state.tsx";
import type { ChatProps } from "./chat-props.ts";

interface UnavailableChatProps extends
  Pick<
    ChatProps,
    | "agent"
    | "children"
    | "className"
    | "maxHeight"
    | "onSourceClick"
    | "placeholder"
    | "ref"
    | "renderMessage"
    | "theme"
  > {
  chat: UseChatResult;
  /** The line shown above the composer, e.g. "This chat isn't available right now." */
  notice: string;
}

/** The composer's fieldset only carries `disabled`: it adds no box of its own. */
const COMPOSER_FIELDSET_STYLE: React.CSSProperties = { display: "contents" };

function ignore(): void {
  // An unavailable chat takes no input: its composer handlers do nothing.
}

/**
 * App-mode chat that no agent can answer. It keeps the page's shape (an
 * existing transcript stays readable, the composer stays in place) but takes
 * no input: the composer and its controls are disabled, and nothing that
 * would send to the absent agent (submit, attach, edit, regenerate) is wired.
 */
export function UnavailableChat(
  {
    chat,
    notice,
    agent,
    children,
    className,
    maxHeight = "100%",
    onSourceClick,
    placeholder = "Type a message...",
    ref,
    renderMessage,
    theme: userTheme,
  }: UnavailableChatProps,
): React.ReactElement {
  const { getBranches, messages, switchBranch } = chat;
  const theme = React.useMemo(() => mergeThemes(defaultChatTheme, userTheme), [userTheme]);
  const error = React.useMemo(() => new Error(notice), [notice]);

  return (
    <ChatRoot
      ref={ref}
      messages={messages}
      input=""
      isLoading={false}
      setInput={ignore}
      onSubmit={ignore}
      agent={agent}
      getBranches={getBranches}
      switchBranch={switchBranch}
      onSourceClick={onSourceClick}
      theme={userTheme}
      maxHeight={maxHeight}
      className={className}
    >
      <ChatMessageList
        messages={messages}
        isLoading={false}
        theme={theme}
        renderMessage={renderMessage}
        renderScrollButton={({ onClick, isAtBottom }) => (
          <ConversationScrollButton onClick={onClick} visible={!isAtBottom} />
        )}
        onSourceClick={onSourceClick}
        getBranches={getBranches}
        switchBranch={switchBranch}
      />

      <ErrorBanner error={error} />

      {/* A disabled fieldset turns off the field and every control in it. */}
      <fieldset disabled style={COMPOSER_FIELDSET_STYLE}>
        <ChatInput
          input=""
          onChange={ignore}
          setInput={ignore}
          onSubmit={ignore}
          isLoading={false}
          placeholder={placeholder}
          theme={theme}
        />
      </fieldset>

      {children}
    </ChatRoot>
  );
}
UnavailableChat.displayName = "UnavailableChat";
