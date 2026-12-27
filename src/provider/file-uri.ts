/** Whether a URI identifies a file returned by the Gemini Files API. */
export function isGeminiFileUri(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname, pathname } = new URL(url);
  return protocol === "https:" && hostname === "generativelanguage.googleapis.com" &&
    /^\/v1[a-z0-9]*\/files\/[^/]+$/.test(pathname);
}
