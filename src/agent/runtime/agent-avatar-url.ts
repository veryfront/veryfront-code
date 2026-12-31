/**
 * The agent avatar URL a run event may carry.
 *
 * A generated avatar's URL loads for everyone, signed in or not, and does not
 * expire, so every surface sends it as it is.
 *
 * @module agent/runtime/agent-avatar-url
 */

/**
 * The avatar URL for a run event, whose wire contract carries only an absolute
 * web URL. Any other value is left out rather than failing the event.
 */
export function agentAvatarUrlForRunEvent(avatarUrl: string | undefined): string | undefined {
  if (!avatarUrl || !URL.canParse(avatarUrl)) return undefined;
  const { protocol } = new URL(avatarUrl);
  return protocol === "https:" || protocol === "http:" ? avatarUrl : undefined;
}
