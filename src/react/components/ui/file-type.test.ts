import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { getFileTypeLabel } from "./file-type.tsx";

it("prefers a recognized extension, then the media subtype, then the generic file label", () => {
  assertEquals(getFileTypeLabel("PdF", "application/octet-stream"), "PDF Document");
  assertEquals(getFileTypeLabel("unknown", "audio/opus"), "OPUS");
  assertEquals(getFileTypeLabel(""), "File");
});
