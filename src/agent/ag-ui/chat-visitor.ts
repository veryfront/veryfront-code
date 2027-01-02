/** Owner of the chats in one browser whose visitor is not signed in. */
import { sha256Hex } from "#veryfront/chat/backend/owner.ts";
import { parseCookies } from "#veryfront/utils/cookie-utils.ts";

const MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
/** 256 random bits, so nobody can guess the cookie of another browser. */
const VISITOR_ID = /^[0-9a-f]{64}$/;

/** A visitor and, for a new one, the `Set-Cookie` value that the browser must keep. */
export interface ChatVisitor {
  owner: string;
  setCookie?: string;
}

/**
 * Read the visitor from the cookie of a request, or create one. A missing or changed cookie gives
 * another visitor, who has no chats. `secure` says that browsers reach the app over HTTPS.
 */
export async function resolveChatVisitor(request: Request, secure: boolean): Promise<ChatVisitor> {
  // Browsers accept the `__Host-` prefix, which blocks subdomains, on secure pages only.
  const name = secure ? "__Host-vf_chat_visitor" : "vf_chat_visitor";
  const id = parseCookies(request.headers.get("cookie") ?? "")[name];
  if (id && VISITOR_ID.test(id)) return { owner: await ownerOf(id) };
  const visitorId = Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const attributes = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_SECONDS}`;
  return {
    owner: await ownerOf(visitorId),
    setCookie: `${name}=${visitorId}; ${attributes}${secure ? "; Secure" : ""}`,
  };
}

/** The stored owner does not reveal the cookie. The prefix keeps visitors apart from users. */
function ownerOf(visitorId: string): Promise<string> {
  return sha256Hex(["veryfront:chat-visitor", visitorId]);
}
