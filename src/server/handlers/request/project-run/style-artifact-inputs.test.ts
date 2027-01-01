import "#veryfront/schemas/_test-setup.ts";
import { VERYFRONT_CONFIG_FILES } from "#veryfront/config/config-files.ts";
import { VeryfrontError } from "#veryfront/errors";
import { createStyleScopeProfile } from "#veryfront/html/styles-builder/style-scope-profile.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../../types.ts";
import {
  findReleaseStyleConfigSource,
  readStylesheetFromAdapter,
  resolveStyleArtifactBuildSelector,
  resolveStyleArtifactSourceFiles,
} from "./style-artifact-inputs.ts";

function context(fs = {}, fields = {}): HandlerContext {
  return { projectDir: "/project", adapter: { fs }, ...fields } as unknown as HandlerContext;
}

describe("style artifact inputs", () => {
  it("uses explicit selectors without mixing in the request domain", () => {
    const ctx = context({}, { parsedDomain: { branch: "main" } });
    assertEquals(resolveStyleArtifactBuildSelector({ release_id: "r1" }, ctx), {
      branch: undefined,
      environmentName: undefined,
      releaseId: "r1",
    });
    assertEquals(resolveStyleArtifactBuildSelector({ environmentName: "preview" }, ctx), {
      branch: undefined,
      environmentName: "preview",
      releaseId: undefined,
    });
    assertEquals(resolveStyleArtifactBuildSelector({}, ctx), {
      branch: "main",
      environmentName: undefined,
      releaseId: undefined,
    });
  });

  it("prefers the request branch over the domain when no selector is configured", () => {
    const requestContext = { branch: "feature" };
    for (const parsedDomain of [undefined, { branch: "main" }]) {
      const ctx = context({}, { requestContext, parsedDomain });
      assertEquals(resolveStyleArtifactBuildSelector({}, ctx), {
        branch: "feature",
        environmentName: undefined,
        releaseId: undefined,
      });
      assertEquals(
        resolveStyleArtifactBuildSelector({ branch: "explicit" }, ctx).branch,
        "explicit",
      );
    }
  });

  it("rejects missing and ambiguous selectors", () => {
    for (const config of [{}, { branch: "main", releaseId: "r1" }]) {
      assertThrows(
        () => resolveStyleArtifactBuildSelector(config, context()),
        VeryfrontError,
        "Exactly one style artifact selector is required",
      );
    }
  });

  it("keeps the adapter's files and content context together", async () => {
    const fs = {
      files: [{ path: "app.tsx" }],
      content: { sourceType: "branch" as const, projectSlug: "app", branch: "main" },
      getAllSourceFiles() {
        return this.files;
      },
      getContentContext() {
        return this.content;
      },
    };
    const result = await resolveStyleArtifactSourceFiles(
      context({ getUnderlyingAdapter: () => fs }),
      createStyleScopeProfile(),
      () => Promise.reject(new Error("Unexpected local collection")),
    );
    assertEquals(result, { files: fs.files, contentContext: fs.content });
  });

  it("collects local files with the selected style profile when no provider exists", async () => {
    const profile = createStyleScopeProfile();
    const files = [{ path: "local.tsx" }];
    const result = await resolveStyleArtifactSourceFiles(context(), profile, (options) => {
      assertEquals(options, { projectDir: "/project", styleProfile: profile });
      return Promise.resolve(files);
    });
    assertEquals(result, { files, contentContext: null });
  });

  it("prefers the wrapper's optional reader and strips leading slashes", async () => {
    const ctx = context({
      readOptionalTextFile: (path: string) => Promise.resolve(path),
      getUnderlyingAdapter: () => ({ readOptionalTextFile: () => "underlying" }),
    });
    assertEquals(await readStylesheetFromAdapter(ctx, "/custom.css"), "custom.css");
  });

  it("continues after missing and empty entries and decodes the first stylesheet", async () => {
    const paths: string[] = [];
    const ctx = context({
      readFile(path: string) {
        paths.push(path);
        if (path === "globals.css") throw new Error("Missing");
        return path === "global.css" ? "" : new TextEncoder().encode("body {}");
      },
    });
    assertEquals(await readStylesheetFromAdapter(ctx), "body {}");
    assertEquals(paths, ["globals.css", "global.css", "styles/globals.css"]);
  });

  it("uses only the requested stylesheet on the underlying adapter", async () => {
    const paths: string[] = [];
    const ctx = context({
      getUnderlyingAdapter: () => ({
        readOptionalTextFile(path: string) {
          paths.push(path);
          return Promise.resolve("");
        },
      }),
    });
    assertEquals(await readStylesheetFromAdapter(ctx, "missing.css"), undefined);
    assertEquals(paths, ["missing.css"]);
  });

  it("uses config filename precedence independently of release listing order", () => {
    const files = [
      { path: "veryfront.config.ts", content: "second" },
      { path: "veryfront.config.js", content: "first" },
    ];
    assertEquals(findReleaseStyleConfigSource(files, VERYFRONT_CONFIG_FILES), {
      fileName: "veryfront.config.js",
      source: "first",
    });
    assertEquals(findReleaseStyleConfigSource([], VERYFRONT_CONFIG_FILES), null);
  });
});
