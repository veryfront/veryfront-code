import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createPagesFileService } from "./pages-file-service.ts";

function publishedFiles(multiProject = false) {
  const { fs } = createMockAdapter();
  fs.files.set("/app/pages/post.mdx", "# Post");
  return Object.assign(fs, {
    isVeryfrontAdapter: () => true,
    getUnderlyingAdapter: () => fs,
    isMultiProjectMode: () => multiProject,
  });
}

describe("Pages file service", () => {
  it("only offers project-confined reads on a virtual filesystem", async () => {
    const fs = publishedFiles();
    const read = createPagesFileService(fs, "/app")!["pages-files"]!;
    const context = { signal: new AbortController().signal };
    assertEquals(await read({ operation: "exists", path: "pages/missing" }, context), false);
    assertEquals(
      await read({ operation: "readFile", path: "/app/pages/post.mdx" }, context),
      "# Post",
    );
    for (const path of ["../outside", "/app-other/file", "pages/../../outside", "bad\0path"]) {
      await assertRejects(
        () => read({ operation: "exists", path }, context),
        Error,
        "Invalid project path",
      );
    }
    await assertRejects(() => read({ operation: "remove", path: "pages" }, context), TypeError);
  });

  it("does not serve local files or use a default project without a request", () => {
    assertEquals(createPagesFileService(createMockAdapter().fs, "/app"), undefined);
    const fs = publishedFiles(true);
    assertThrows(() => createPagesFileService(fs, "/app"), Error, "unavailable");
  });
});
