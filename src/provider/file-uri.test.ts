import { assertEquals } from "#veryfront/testing/assert.ts";
import { isGeminiFileUri } from "./file-uri.ts";

Deno.test("Gemini file URIs match the Files API resource and origin", () => {
  for (
    const url of [
      "https://generativelanguage.googleapis.com/v1/files/clip",
      "https://generativelanguage.googleapis.com/v1beta/files/clip",
    ]
  ) assertEquals(isGeminiFileUri(url), true);
  for (
    const url of [
      "not a URL",
      "http://generativelanguage.googleapis.com/v1beta/files/clip",
      "https://example.com/v1beta/files/clip",
      "https://generativelanguage.googleapis.com.example.com/v1beta/files/clip",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini",
      "https://generativelanguage.googleapis.com/v1beta/files/clip/extra",
    ]
  ) assertEquals(isGeminiFileUri(url), false);
});
