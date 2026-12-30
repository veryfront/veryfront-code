/**
 * Load jsdom only when a test needs a DOM. Its CommonJS initialization
 * synchronously requires ESM dependencies, which can block Deno while the
 * test module graph is still loading (denoland/deno#37354).
 */
export async function createTestDom(html: string, options?: { url: string }) {
  const { JSDOM } = await import("npm:jsdom@28.0.0");
  return new JSDOM(html, options);
}
