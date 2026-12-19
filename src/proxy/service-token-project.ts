const MAX_TOKEN_PAYLOAD_LENGTH = 64 * 1024;
const MAX_PROJECT_ID_LENGTH = 512;

/**
 * Read the `projectId` claim of a service token.
 *
 * The signature is not verified: the result only decides whether the proxy
 * keeps or replaces a token it obtained itself, and the API verifies the token
 * on every use. Returns `undefined` for anything that is not a JWT carrying a
 * non-empty string claim.
 */
export function readServiceTokenProjectId(token: string): string | undefined {
  const segments = token.split(".");
  if (segments.length !== 3) return undefined;
  const encoded = segments[1]!;
  if (encoded.length === 0 || encoded.length > MAX_TOKEN_PAYLOAD_LENGTH) return undefined;
  try {
    const base64 = encoded.replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(
      atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")),
      (char) => char.charCodeAt(0),
    );
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(payload, "projectId");
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    const value: unknown = descriptor.value;
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_PROJECT_ID_LENGTH) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}
