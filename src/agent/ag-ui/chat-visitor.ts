/** Owner of the chats in one browser whose visitor is not signed in. */
import { sha256Hex } from "#veryfront/chat/backend/owner.ts";
import { constantTimeEqual } from "#veryfront/security/utils/constant-time.ts";
import { parseCookies } from "#veryfront/utils/cookie-utils.ts";

const MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const VISITOR_ID = /^[0-9a-f]{64}$/;

/** A visitor and, for a new one, the `Set-Cookie` value that the browser must keep. */
export interface ChatVisitor {
  owner: string;
  setCookie?: string;
}

/**
 * Read the visitor from the signed cookie of a request, or create one. A missing, changed or
 * foreign cookie gives a new visitor, who has no chats.
 */
export async function resolveChatVisitor(
  request: Request,
  sign: (visitorId: string) => Promise<string>,
): Promise<ChatVisitor> {
  const secure = new URL(request.url).protocol === "https:";
  // Browsers accept the `__Host-` prefix, which blocks subdomains, on secure pages only.
  const name = secure ? "__Host-vf_chat_visitor" : "vf_chat_visitor";
  const cookie = parseCookies(request.headers.get("cookie") ?? "")[name];
  const [id = "", signature = ""] = cookie?.split(".") ?? [];
  if (VISITOR_ID.test(id) && constantTimeEqual(signature, await sign(id))) {
    return { owner: await ownerOf(id) };
  }
  const visitorId = Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const attributes = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_SECONDS}`;
  return {
    owner: await ownerOf(visitorId),
    setCookie: `${name}=${visitorId}.${await sign(visitorId)}; ${attributes}${
      secure ? "; Secure" : ""
    }`,
  };
}

/** The stored owner does not reveal the cookie. The prefix keeps visitors apart from users. */
function ownerOf(visitorId: string): Promise<string> {
  return sha256Hex(["veryfront:chat-visitor", visitorId]);
}

/** Sign a visitor ID with a key that only the server has. */
export async function signChatVisitor(secret: string, visitorId: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`veryfront chat visitor v1\n${visitorId}`),
  );
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
