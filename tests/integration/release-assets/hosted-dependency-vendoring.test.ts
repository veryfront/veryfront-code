/**
 * Hosted release asset builds through the real build executor, per dependency
 * mode. Mode selection and metrics are unit-tested beside the module.
 */
import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";

import { ExtensionLoader } from "#veryfront/extensions/index.ts";
import { createServerBuiltinExtensions } from "#veryfront/server/runtime-extensions.ts";
import {
  RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_PROJECTS_ENV,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ROLLOUT_PERCENT_ENV,
  RELEASE_ASSET_MAX_SIZE_BYTES,
} from "#veryfront/release-assets/constants.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import {
  assert,
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import type { recordReleaseAssetBuild } from "#veryfront/observability/metrics/index.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { clearReactVersionCache } from "#veryfront/transforms/esm/package-registry.ts";
import {
  type ReleaseAssetBuildClient,
  type ReleaseAssetBuildInput,
  type ReleaseAssetHttpDependencyVendor,
  type ReleaseAssetVendorResult,
  runReleaseAssetBuild,
} from "#veryfront/release-assets/build-executor.ts";
import {
  type HostedReleaseAssetBuildInput,
  resolveHostedDependencyVendor,
  runHostedReleaseAssetBuild,
} from "#veryfront/release-assets/hosted-dependency-vendoring.ts";
import { parseReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";

interface Recorded {
  began: boolean;
  uploads: Array<{ hash: string; contentType: string; text: string }>;
  manifest: unknown;
  states: Array<{ state: string; error?: string }>;
}

type MetricInput = Parameters<typeof recordReleaseAssetBuild>[0];

function newRecord(): Recorded {
  return { began: false, uploads: [], manifest: null, states: [] };
}

function makeClient(
  files: Array<{ path: string; content: string }>,
  rec: Recorded,
): ReleaseAssetBuildClient {
  return {
    startReleaseAssetManifestBuild: () => {
      rec.began = true;
      return Promise.resolve({ id: "b1", manifest_version: 7, state: "building" });
    },
    listAllReleaseFiles: () => Promise.resolve(files),
    writeReleaseAsset: (_v, hash, contentType, bytes) => {
      rec.uploads.push({ hash, contentType, text: new TextDecoder().decode(bytes) });
      return Promise.resolve({ stored: true, existed: false });
    },
    writeReleaseAssetManifest: (_v, manifest) => {
      rec.manifest = manifest;
      return Promise.resolve({ state: "ready", manifest_version: 7 });
    },
    updateReleaseAssetManifestState: (_v, state, error) => {
      rec.states.push({ state, error });
      return Promise.resolve(undefined);
    },
    compileProjectCss: () =>
      Promise.resolve({
        css: "/* test release CSS */",
        styleProfileHash: "d".repeat(64),
        cssPipelineIdentity: "test-css-pipeline@1",
      }),
  };
}

function hostedInput(
  client: ReleaseAssetBuildClient,
  transform: ReleaseAssetBuildInput["transform"] = (source) => Promise.resolve(source),
): HostedReleaseAssetBuildInput {
  return {
    projectReference: "demo",
    projectId: "proj-uuid",
    releaseId: "rel-uuid",
    releaseVersion: 5,
    releaseVersionRef: "rel-uuid",
    adapter: {} as RuntimeAdapter,
    loadConfig: () => Promise.resolve({ experimental: { rsc: true } } as VeryfrontConfig),
    client,
    transform,
  };
}

/** Rewrites every HTTP import to a local file and returns it as a dependency. */
const fakeVendor: ReleaseAssetHttpDependencyVendor = (code) => {
  const urls = [
    ...new Set(
      [...code.matchAll(/["'](https?:\/\/[^"']+)["']/g)]
        .map((match) => match[1])
        .filter((url): url is string => typeof url === "string"),
    ),
  ];
  let rewritten = code;
  const dependencies = urls.map((url, index) => {
    const specifier = `file:///tmp/veryfront-http-bundle/http-${index}-${url.length}.mjs`;
    rewritten = rewritten.replaceAll(url, specifier);
    return {
      specifier,
      manifestKey: url,
      code: `export const sourceUrl = ${JSON.stringify(url)};`,
    };
  });
  return Promise.resolve<ReleaseAssetVendorResult>({ code: rewritten, dependencies });
};

const DEPENDENCY_URL = "https://esm.sh/framer-motion@11";
const DEPENDENCY_FILES = [{
  path: "pages/index.tsx",
  content: 'import motion from "framer-motion"; export default motion;',
}];
const dependencyTransform: ReleaseAssetBuildInput["transform"] = () =>
  Promise.resolve(`import motion from "${DEPENDENCY_URL}"; export default motion;`);

describe("hosted release asset build (integration)", () => {
  const tempDirs: string[] = [];

  async function tmp(): Promise<string> {
    const dir = await Deno.makeTempDir({ prefix: "vf-hosted-rab-test-" });
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    clearReactVersionCache();
    for (const dir of tempDirs.splice(0)) {
      await Deno.remove(dir, { recursive: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await stopEsbuild();
  });

  it("gate off: output is identical to a direct source-mode build", async () => {
    const files = [
      { path: "pages/index.tsx", content: "export default () => null;" },
      { path: "pages/about.tsx", content: "export default () => null;" },
    ];
    const direct = newRecord();
    const directResult = await runReleaseAssetBuild(
      { ...hostedInput(makeClient(files, direct)), dependencyMode: "source" },
      await tmp(),
    );
    const hosted = newRecord();
    let resolved = false;
    const hostedResult = await runHostedReleaseAssetBuild(
      hostedInput(makeClient(files, hosted)),
      await tmp(),
      {
        enabled: false,
        resolveVendor: () => {
          resolved = true;
          return fakeVendor;
        },
        record: () => {},
      },
    );

    assertEquals(resolved, false);
    assertEquals(hostedResult, directResult);
    assertEquals(hosted.uploads, direct.uploads);
    const directManifest = parseReleaseAssetManifest(direct.manifest);
    const hostedManifest = parseReleaseAssetManifest(hosted.manifest);
    assertExists(directManifest);
    assertExists(hostedManifest);
    assertEquals(hostedManifest.dependencyMode, "source");
    assertEquals(hostedManifest.dependencies, {});
    assertEquals(
      { ...hostedManifest, createdAt: "" },
      { ...directManifest, createdAt: "" },
    );
  });

  async function buildWithHostedVendor(
    rec: Recorded,
    upstream: (url: string) => Response,
    record: (metric: MetricInput) => void = () => {},
  ) {
    const loader = new ExtensionLoader({ debug() {}, info() {}, warn() {}, error() {} });
    const providers = createServerBuiltinExtensions((key) => key === "PROXY_MODE" ? "1" : undefined)
      .filter(({ extension }) =>
        extension.contracts?.provides?.includes(RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT)
      );
    try {
      await loader.setupAll(providers, {});
      const dir = await tmp();
      return await withMockFetch(
        (url) => Promise.resolve(upstream(String(url))),
        () =>
          runHostedReleaseAssetBuild(
            hostedInput(makeClient(DEPENDENCY_FILES, rec), dependencyTransform),
            dir,
            { enabled: true, record },
          ),
      );
    } finally {
      await loader.teardownAll();
      assertEquals(resolveHostedDependencyVendor(), undefined);
    }
  }

  /** The published manifest and uploads match a build with the gate off. */
  async function assertPublishedLikeGateOff(rec: Recorded): Promise<void> {
    const off = newRecord();
    const result = await runHostedReleaseAssetBuild(
      hostedInput(makeClient(DEPENDENCY_FILES, off), dependencyTransform),
      await tmp(),
      { enabled: false, record: () => {} },
    );
    assertEquals(result.success, true, result.error);
    const manifest = parseReleaseAssetManifest(rec.manifest);
    const offManifest = parseReleaseAssetManifest(off.manifest);
    assertExists(manifest);
    assertExists(offManifest);
    assertEquals(manifest.dependencyMode, "source");
    assertEquals({ ...manifest, createdAt: "" }, { ...offManifest, createdAt: "" });
    assertEquals(rec.uploads, off.uploads);
  }

  function javascript(code: string) {
    return new Response(code, { headers: { "content-type": "text/javascript" } });
  }

  it("gate on: publishes verified content-addressed dependency artifacts", async () => {
    const rec = newRecord();
    const metrics: MetricInput[] = [];

    const result = await buildWithHostedVendor(
      rec,
      (url) =>
        url === DEPENDENCY_URL
          ? javascript('export { default } from "./motion.mjs";')
          : javascript("export default 1;"),
      (m) => metrics.push(m),
    );

    assertEquals(result.success, true, result.error);
    const manifest = parseReleaseAssetManifest(rec.manifest);
    assertExists(manifest);
    assertEquals(manifest.dependencyMode, "immutable");
    const dependency = manifest.dependencies[DEPENDENCY_URL];
    assertExists(dependency);
    const upload = rec.uploads.find((entry) => entry.hash === dependency.contentHash);
    assertExists(upload);
    const child = manifest.dependencies["https://esm.sh/motion.mjs"];
    assertExists(child);
    assertStringIncludes(upload.text, `/_vf/assets/${child.contentHash}.js`);
    assert(rec.uploads.some((entry) => entry.hash === child.contentHash));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(upload.text));
    assertEquals(
      Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join(""),
      dependency.contentHash,
    );
    const pageHash = manifest.modules["pages/index.tsx"]?.contentHash;
    const page = rec.uploads.find((entry) => entry.hash === pageHash);
    assertExists(page);
    assertStringIncludes(page.text, `/_vf/assets/${dependency.contentHash}.js`);
    assert(!page.text.includes(DEPENDENCY_URL));

    assertEquals(metrics.length, 1);
    assertEquals(metrics[0]!.dependencyMode, "immutable");
    assertEquals(metrics[0]!.outcome, "success");
    assertEquals(metrics[0]!.dependencyCount, Object.keys(manifest.dependencies).length);
    assertEquals(metrics[0]!.failureCode, undefined);
  });

  for (
    const [failure, response] of [
      ["denied redirect", () => Response.redirect("https://denied.example/mod.js")],
      ["denied child", () => javascript('import "https://denied.example/mod.js";')],
      ["missing child", () => javascript('import "./missing.js";')],
      ["unknown dynamic import", () => javascript("export const load = (id) => import(id);")],
      ["oversized response", () =>
        new Response("export default 1;", {
          headers: {
            "content-type": "text/javascript",
            "content-length": String(RELEASE_ASSET_MAX_SIZE_BYTES + 1),
          },
        })],
    ] as const
  ) {
    it(`gate on: ${failure} falls back to a complete source build`, async () => {
      const rec = newRecord();
      const requests: string[] = [];
      const result = await buildWithHostedVendor(rec, (url) => {
        requests.push(url);
        if (url === DEPENDENCY_URL) return response();
        if (url === "https://esm.sh/missing.js") return new Response(null, { status: 404 });
        return javascript("export default 1;");
      });
      assert(requests.includes(DEPENDENCY_URL));
      assert(requests.every((url) => new URL(url).origin === "https://esm.sh"));
      assertEquals(result.success, true, result.error);
      assertEquals(rec.states, []);
      await assertPublishedLikeGateOff(rec);
    });
  }

  it("gate on: a cycle publishes deterministic immutable assets without fallback", async () => {
    const builds: Recorded[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const rec = newRecord();
      const metrics: MetricInput[] = [];
      const result = await buildWithHostedVendor(
        rec,
        (url) =>
          url === DEPENDENCY_URL
            ? javascript(`import "${DEPENDENCY_URL}"; export default 1;`)
            : javascript("export default 1;"),
        (metric) => metrics.push(metric),
      );
      assertEquals(result.success, true, result.error);
      const manifest = parseReleaseAssetManifest(rec.manifest);
      assertExists(manifest);
      assertEquals(manifest.dependencyMode, "immutable");
      const dependency = manifest.dependencies[DEPENDENCY_URL];
      assertExists(dependency);
      const upload = rec.uploads.find((entry) => entry.hash === dependency.contentHash);
      assertExists(upload);
      assert(!upload.text.includes("https://"));
      const module = await import(`data:text/javascript,${encodeURIComponent(upload.text)}`);
      assertEquals(module.default, 1);
      const page = rec.uploads.find((entry) =>
        entry.hash === manifest.modules["pages/index.tsx"]?.contentHash
      );
      assertExists(page);
      assertStringIncludes(page.text, `/_vf/assets/${dependency.contentHash}.js`);
      assert(!page.text.includes(DEPENDENCY_URL));
      assertEquals(metrics.length, 1);
      assertEquals(metrics[0]!.dependencyMode, "immutable");
      assertEquals(metrics[0]!.outcome, "success");
      assertEquals(metrics[0]!.failureCode, undefined);
      assertEquals(rec.states, []);
      builds.push(rec);
    }
    assertEquals(builds[0]!.uploads, builds[1]!.uploads);
  });

  it("gate on without a vendor: fails typed and leaves no build output", async () => {
    const rec = newRecord();
    const tempDir = await tmp();

    const error = await assertRejects(
      () =>
        runHostedReleaseAssetBuild(
          hostedInput(makeClient(DEPENDENCY_FILES, rec), dependencyTransform),
          tempDir,
          { enabled: true, resolveVendor: () => undefined, record: () => {} },
        ),
      VeryfrontError,
    );

    assert(error instanceof VeryfrontError);
    assertEquals(error.slug, "release-dependency-vendor-missing");
    assertEquals(rec.began, false);
    assertEquals(rec.uploads, []);
    assertEquals(rec.manifest, null);
    assertEquals(rec.states, []);
    assertEquals([...Deno.readDirSync(tempDir)], []);
  });

  it("gate on: a failing vendor publishes a source build and no dependency graph", async () => {
    const rec = newRecord();
    const metrics: MetricInput[] = [];

    const result = await runHostedReleaseAssetBuild(
      hostedInput(makeClient(DEPENDENCY_FILES, rec), dependencyTransform),
      await tmp(),
      {
        enabled: true,
        resolveVendor: () => () => Promise.reject(new Error("upstream refused")),
        record: (m) => metrics.push(m),
      },
    );

    assertEquals(result.success, true, result.error);
    assertEquals(rec.states, []);
    await assertPublishedLikeGateOff(rec);
    assertEquals(metrics.map((m) => [m.dependencyMode, m.outcome]), [
      ["immutable", "fallback"],
      ["source", "success"],
    ]);
    assertEquals(metrics[0]!.failureCode, undefined);
    assertEquals(metrics[0]!.dependencyCount, undefined);
  });

  it("decides a build by its project", async () => {
    const names = [
      [RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG, "1"],
      [RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ROLLOUT_PERCENT_ENV, "0"],
      [RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_PROJECTS_ENV, "listed"],
    ] as const;
    const before = names.map(([name]) => getHostEnv(name));
    const modes: (string | undefined)[] = [];
    try {
      for (const [name, value] of names) setEnv(name, value);
      for (const projectId of ["listed", "other"]) {
        await runHostedReleaseAssetBuild(
          { ...hostedInput(makeClient([], newRecord())), projectId },
          await tmp(),
          {
            resolveVendor: () => () => Promise.reject(new Error("not used")),
            run: (input) => {
              modes.push(input.dependencyMode);
              return Promise.resolve({
                success: true,
                state: "ready",
                moduleCount: 1,
                cssCount: 0,
                routeCount: 1,
                coverageFailures: [],
              });
            },
            record: () => {},
          },
        );
      }
    } finally {
      names.forEach(([name], index) => {
        const value = before[index];
        if (value === undefined) deleteEnv(name);
        else setEnv(name, value);
      });
    }
    assertEquals(modes, ["immutable", "source"]);
  });
});
