import * as React from "react";
import type { UseChatResult } from "#veryfront/agent/react";
import { defaultChatTheme, mergeThemes } from "../theme.ts";
import { useUpload } from "./hooks/use-upload.ts";
import { attachmentsToFileParts, hasPendingAttachments } from "./chat-attachments.ts";

import { ChatRoot } from "./composition/chat-root.tsx";
import { ChatInput } from "./composition/chat-composer.tsx";
import { ChatMessageList } from "./composition/chat-message-list.tsx";
import { ChatEmpty } from "./composition/chat-empty.tsx";
import { ErrorBanner } from "./composition/error-banner.tsx";
import { ChatMessagesSkeleton } from "./components/chat-messages-skeleton.tsx";
import { ConversationScrollButton } from "./components/empty-state.tsx";
import { InferenceBadge } from "./components/inference-badge.tsx";
import type { ChatProps } from "./chat-props.ts";

// Chat — Preset component
// Composes ChatRoot, ChatMessageList, ChatInput, ChatEmpty, etc. into a
// full-featured chat UI with sensible defaults. For custom layouts, use the
// building blocks directly.

interface ControlledChatProps extends Omit<ChatProps, "chat"> {
  chat: UseChatResult;
  /** App mode can replace the session submit to fold in managed attachments. */
  submit?: (e?: React.FormEvent) => void | Promise<void>;
  /**
   * App mode sets this when the chat cannot answer (its agent does not exist):
   * the line is shown above the composer, and the composer, attachments and
   * the edit and regenerate actions are turned off.
   */
  unavailable?: string;
}
/** The composer's fieldset only carries `disabled`: it adds no box of its own. */
const COMPOSER_FIELDSET_STYLE: React.CSSProperties = { display: "contents" };

/** Render controlled chat from one complete session object. */
export function ControlledChat(
  {
    chat,
    submit,
    placeholder = "Type a message...",
    maxHeight = "100%",
    className,
    theme: userTheme,
    renderMessage,
    suggestions: suggestionsProp,
    onSuggestionSelect,
    emptyState,
    initializing = false,
    unavailable,
    skeleton,
    agent,
    onSourceClick,
    uploadApi,
    onAttach,
    onSelectAttachment,
    onDrop,
    attachAccept,
    attachments,
    onRemoveAttachment,
    onFeedback,
    toolbarStart,
    children,
    ref,
  }: ControlledChatProps,
): React.ReactElement {
  const {
    activeModel,
    editMessage,
    error,
    getBranches,
    handleInputChange: onChange,
    handleSubmit: sessionSubmit,
    inferenceMode,
    input,
    isLoading,
    messages,
    model,
    reload,
    sendMessage,
    setInput,
    setModel: onModelChange,
    status,
    stop,
    streamingMessageId,
    switchBranch,
  } = chat;
  const onSubmit = submit ?? sessionSubmit;
  const models = agent?.models;
  const suggestions = suggestionsProp ?? agent?.suggestions;
  const theme = React.useMemo(() => mergeThemes(defaultChatTheme, userTheme), [userTheme]);

  // --- Attachments (batteries-included) ---
  // The composer's `+` menu and drag-to-attach are on by default: when the
  // caller wires none of the attachment props, `<Chat>` manages the pending
  // files itself so `<Chat />` "just works". Pass any attachment prop to take
  // control, or compose `ChatInput` without its Attach leaf to omit it.
  const isAttachControlled = onAttach !== undefined ||
    onDrop !== undefined ||
    attachments !== undefined ||
    onRemoveAttachment !== undefined ||
    onSelectAttachment !== undefined;
  // When the caller wires no attachment props, `<Chat>` self-manages pending
  // files through `useUpload` — the SAME hook app-mode uses — so drag/`+`
  // uploads get an instant thumbnail (`preview`) and a resolved `url` (base64
  // `data:` by default, or a durable POST when `uploadApi` is set). The old
  // path only recorded name/size, so pills had no preview and never sent.
  const upload = useUpload({ url: uploadApi });
  const manageAttachments = !isAttachControlled;

  // An unavailable chat takes no files either: no `+` control and no drop target.
  const attachHandler = isAttachControlled ? onAttach : upload.upload;
  const dropHandler = isAttachControlled ? onDrop : upload.upload;
  const effectiveOnAttach = unavailable ? undefined : attachHandler;
  const effectiveOnDrop = unavailable ? undefined : dropHandler;
  const effectiveAttachments = isAttachControlled ? attachments : upload.attachments;
  const effectiveOnRemove = isAttachControlled ? onRemoveAttachment : upload.remove;

  // Attachments must ride along on submit in both managed and controlled mode.
  // The session's `handleSubmit` only carries text, so any resolved files use
  // `sendMessage({ text, files })` and the text-only path delegates normally.
  const handleSubmit = React.useCallback((e?: React.FormEvent) => {
    if (unavailable) {
      e?.preventDefault();
      return;
    }
    const submittedAttachments = effectiveAttachments ?? [];
    // Wait for pending uploads: sending now would carry only the resolved
    // files and silently drop the one still in flight.
    if (hasPendingAttachments(submittedAttachments)) {
      e?.preventDefault();
      return;
    }
    const files = attachmentsToFileParts(submittedAttachments);
    if (files.length > 0) {
      e?.preventDefault();
      void sendMessage({ text: input.trim(), files });
      setInput("");
      if (manageAttachments) upload.clear();
      else {
        for (const attachment of submittedAttachments) {
          if (attachment.url) effectiveOnRemove?.(attachment.id);
        }
      }
      return;
    }
    void onSubmit(e);
  }, [
    effectiveAttachments,
    sendMessage,
    input,
    setInput,
    manageAttachments,
    upload,
    effectiveOnRemove,
    onSubmit,
    unavailable,
  ]);

  const unavailableNotice = React.useMemo(() => new Error(unavailable), [unavailable]);
  // Editing or regenerating a message would send to the same absent agent.
  const editMessageAction = unavailable ? undefined : editMessage;
  const reloadAction = unavailable ? undefined : reload;

  const isEmpty = messages.length === 0;
  // The message list renders unless an empty thread shows the skeleton or the idle hero.
  const showsTranscript = !isEmpty || (!isLoading && !initializing && !emptyState);

  const composer = (
    <ChatInput
      input={input}
      onChange={onChange}
      setInput={setInput}
      onSubmit={handleSubmit}
      isLoading={isLoading}
      placeholder={placeholder}
      theme={theme}
      stop={stop}
      models={models}
      model={model}
      onModelChange={onModelChange}
      onAttach={effectiveOnAttach}
      onSelectAttachment={onSelectAttachment}
      onDrop={effectiveOnDrop}
      attachAccept={attachAccept}
      attachments={effectiveAttachments}
      onRemoveAttachment={effectiveOnRemove}
      toolbarStart={toolbarStart}
    >
      {inferenceMode && inferenceMode !== "cloud" && (
        <InferenceBadge inferenceMode={inferenceMode} />
      )}
    </ChatInput>
  );

  return (
    <ChatRoot
      ref={ref}
      messages={messages}
      input={input}
      isLoading={isLoading}
      status={status}
      streamingMessageId={streamingMessageId}
      error={error}
      setInput={setInput}
      onSubmit={handleSubmit}
      onStop={stop}
      onReload={reloadAction}
      model={model}
      models={models}
      onModelChange={onModelChange}
      agent={agent}
      attachments={effectiveAttachments}
      onAttach={effectiveOnAttach}
      onRemoveAttachment={effectiveOnRemove}
      editMessage={editMessageAction}
      getBranches={getBranches}
      switchBranch={switchBranch}
      onFeedback={onFeedback}
      onSourceClick={onSourceClick}
      theme={userTheme}
      maxHeight={maxHeight}
      className={className}
    >
      {isEmpty && (isLoading || initializing)
        // History or agent metadata still loading → skeleton, not an idle placeholder.
        ? (skeleton ?? <ChatMessagesSkeleton />)
        : isEmpty && emptyState
        // The idle hero is opt-in: without `emptyState` an empty thread is a blank canvas.
        ? (
          <ChatEmpty
            icon={emptyState.icon}
            title={emptyState.title}
            description={emptyState.description}
            suggestions={unavailable ? undefined : suggestions}
            onSuggestionSelect={onSuggestionSelect}
          />
        )
        : (
          <ChatMessageList
            messages={messages}
            isLoading={isLoading}
            error={error}
            onRetry={reloadAction}
            theme={theme}
            renderMessage={renderMessage}
            model={activeModel || model}
            renderScrollButton={({ onClick, isAtBottom }) => (
              <ConversationScrollButton onClick={onClick} visible={!isAtBottom} />
            )}
            onSourceClick={onSourceClick}
            inferenceMode={inferenceMode}
            editMessage={editMessageAction}
            getBranches={getBranches}
            switchBranch={switchBranch}
            onFeedback={onFeedback}
          />
        )}

      {/* With no transcript to end, the notice sits above the composer instead. */}
      {error && !showsTranscript && <ErrorBanner error={error} onRetry={reloadAction} />}

      {unavailable && <ErrorBanner error={unavailableNotice} />}

      {
        /* An unavailable chat keeps its composer on the page but takes no input:
          a disabled fieldset turns off the field and every control in it. */
      }
      {unavailable
        ? <fieldset disabled style={COMPOSER_FIELDSET_STYLE}>{composer}</fieldset>
        : composer}

      {children}
    </ChatRoot>
  );
}
ControlledChat.displayName = "ControlledChat";
