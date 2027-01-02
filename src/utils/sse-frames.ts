import { replacePrivateRegExp } from "#veryfront/security/private-regexp.ts";

/** Largest SSE frame a decoder buffers before it gives up on the stream. */
export const MAX_SSE_FRAME_CHARS = 8 * 1024 * 1024;

/** Normalize CRLF and lone CR line ends to LF. */
export function normalizeNewlines(value: string): string {
  return replacePrivateRegExp(/\r/g, replacePrivateRegExp(/\r\n/g, value, "\n"), "\n");
}

/** Split LF-normalized SSE text into complete frames and the unterminated remainder. */
export function splitSseFrames(value: string): { frames: string[]; remainder: string } {
  const blocks = value.split("\n\n");
  return {
    frames: blocks.slice(0, -1),
    remainder: blocks.at(-1) ?? "",
  };
}

export function isCommentOnlySseFrame(raw: string): boolean {
  return raw
    .split("\n")
    .every((line) => line.trim().length === 0 || line.trimStart().startsWith(":"));
}

/** Hold a trailing CR until the next chunk or EOF disambiguates it. */
export function normalizeSseChunk(
  text: string,
  done: boolean,
  state: { pendingCR: boolean },
): string {
  if (state.pendingCR) {
    text = "\r" + text;
    state.pendingCR = false;
  }
  if (!done && text.endsWith("\r")) {
    text = text.slice(0, -1);
    state.pendingCR = true;
  }
  return normalizeNewlines(text);
}

/** Exclude only a possible blank-line delimiter until the next chunk settles it. */
export function pendingSseSeparatorLength(buffer: string): number {
  if (buffer.endsWith("\r\n\r")) return 3;
  if (buffer.endsWith("\r\n")) return 2;
  return buffer.endsWith("\n") || buffer.endsWith("\r") ? 1 : 0;
}
