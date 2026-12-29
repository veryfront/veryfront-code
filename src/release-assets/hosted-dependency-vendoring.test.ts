import "#veryfront/schemas/_test-setup.ts";

import type { VeryfrontConfig } from "#veryfront/config";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { register, unregister } from "#veryfront/extensions/contracts.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { deleteEnv, getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { resolveDependencyPinningCohort } from "#veryfront/transforms/esm/dependency-pinning-cohort.ts";
import type { recordReleaseAssetBuild } from "#veryfront/observability/metrics/index.ts";
import type {
  ReleaseAssetBuildClient,
  ReleaseAssetBuildInput,
  ReleaseAssetBuildResult,
  ReleaseAssetHttpDependencyVendor,
} from "./build-executor.ts";
import {
  DEPENDENCY_PINNING_ENV_FLAG,
  RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG,
  RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_PROJECTS_ENV,
  RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ROLLOUT_PERCENT_ENV,
} from "./constants.ts";
import {
  type HostedReleaseAssetBuildInput,
  isHostedDependencyVendoringEnabled,
  resolveHostedDependencyVendor,
  runHostedReleaseAssetBuild,
  selectHostedReleaseAssetDependencyMode,
} from "./hosted-dependency-vendoring.ts";

type MetricInput = Parameters<typeof recordReleaseAssetBuild>[0];

const TEMP_DIR = "/unused-temp-dir";
const fakeVendor: ReleaseAssetHttpDependencyVendor = (code) =>
  Promise.resolve({ code, dependencies: [] });

const READY: ReleaseAssetBuildResult = {
  success: true,
  state: "ready",
  moduleCount: 1,
  cssCount: 0,
  routeCount: 1,
  coverageFailures: [],
};

function envReader(values: Record<string, string>): (name: string) => string | undefined {
  return (name) => values[name];
}

function makeClient(calls: string[]): ReleaseAssetBuildClient {
  return {
    beginReleaseAssetManifestBuild: () => {
      calls.push("begin");
      return Promise.resolve({ id: "b1", manifest_version: 7, state: "building" });
    },
    listAllReleaseFiles: () => {
      calls.push("list");
      return Promise.resolve([]);
    },
    uploadReleaseAsset: () => {
      calls.push("upload");
      return Promise.resolve({ stored: true, existed: false });
    },
    putReleaseAssetManifest: () => {
      calls.push("put");
      return Promise.resolve({ state: "ready", manifest_version: 7 });
    },
    reportReleaseAssetManifestState: () => {
      calls.push("report");
      return Promise.resolve(undefined);
    },
    compileProjectCss: () => {
      calls.push("css");
      return Promise.resolve(null);
    },
  };
}

function hostedInput(client: ReleaseAssetBuildClient): HostedReleaseAssetBuildInput {
  return {
    projectReference: "demo",
    projectId: "proj-uuid",
    releaseId: "rel-uuid",
    releaseVersion: 5,
    releaseVersionRef: "rel-uuid",
    adapter: {} as RuntimeAdapter,
    loadConfig: () => Promise.resolve({} as VeryfrontConfig),
    client,
    transform: (source) => Promise.resolve(source),
  };
}

describe("release-assets/hosted-dependency-vendoring", () => {
  afterEach(() => {
    unregister(RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT);
  });

  describe("gate", () => {
    it("is off unless the hosted gate is exactly 1", () => {
      const flag = RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG;
      assertEquals(isHostedDependencyVendoringEnabled("proj-uuid", envReader({})), false);
      assertEquals(
        isHostedDependencyVendoringEnabled("proj-uuid", envReader({ [flag]: "true" })),
        false,
      );
      assertEquals(
        isHostedDependencyVendoringEnabled("proj-uuid", envReader({ [flag]: "0" })),
        false,
      );
      assertEquals(
        isHostedDependencyVendoringEnabled("proj-uuid", envReader({ [flag]: "1" })),
        true,
      );
    });

    it("ignores the consumer import-map flag and dependency pinning", () => {
      assertEquals(
        isHostedDependencyVendoringEnabled(
          "proj-uuid",
          envReader({
            [RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG]: "1",
            [DEPENDENCY_PINNING_ENV_FLAG]: "1",
          }),
        ),
        false,
      );
    });
  });

  describe("rollout percentage", () => {
    const projects = Array.from({ length: 1_000 }, (_, index) => `project-${index}`);
    const covered = (percent?: string, extra: Record<string, string> = {}) => {
      const readEnv = envReader({
        [RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG]: "1",
        ...(percent === undefined
          ? {}
          : { [RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ROLLOUT_PERCENT_ENV]: percent }),
        ...extra,
      });
      return projects.filter((id) => isHostedDependencyVendoringEnabled(id, readEnv));
    };

    it("covers every project when unset or 100, and none at 0 or when malformed", () => {
      assertEquals(covered().length, 1_000);
      assertEquals(covered("100").length, 1_000);
      for (const percent of ["0", "", "ten", "101", "-5"]) {
        assertEquals(covered(percent), [], `percent "${percent}"`);
      }
    });

    it("picks a stable share of projects, and keeps them when it grows", () => {
      const ten = covered("10");
      const fifty = new Set(covered("50"));
      assert(ten.length > 70 && ten.length < 130, `10% picked ${ten.length}`);
      assert(fifty.size > 440 && fifty.size < 560, `50% picked ${fifty.size}`);
      assertEquals(covered("10"), ten);
      assertEquals(ten.every((id) => fifty.has(id)), true);
    });

    it("picks other projects than dependency pinning does at the same percentage", () => {
      const pinned = projects.filter((id) =>
        resolveDependencyPinningCohort(id, { rolloutBasisPoints: 1_000, projectAllowlist: [] })
      );
      assert(covered("10").filter((id) => pinned.includes(id)).length < 40);
    });

    it("adds listed projects at any percentage, but not while the flag is off", () => {
      const list = { [RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_PROJECTS_ENV]: "project-7" };
      assertEquals(covered("0", list), ["project-7"]);
      assertEquals(isHostedDependencyVendoringEnabled("project-7", envReader(list)), false);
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
            { ...hostedInput(makeClient([])), projectId },
            TEMP_DIR,
            {
              resolveVendor: () => fakeVendor,
              run: (input) => {
                modes.push(input.dependencyMode);
                return Promise.resolve(READY);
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

  describe("selectHostedReleaseAssetDependencyMode", () => {
    it("gate off: source mode, and the vendor is never resolved", () => {
      let resolved = false;
      const selection = selectHostedReleaseAssetDependencyMode({
        enabled: false,
        resolveVendor: () => {
          resolved = true;
          return fakeVendor;
        },
      });
      assertEquals(selection, { dependencyMode: "source" });
      assertEquals(resolved, false);
    });

    it("gate on: immutable mode with the vendor registered under the contract", () => {
      register(RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT, fakeVendor);
      const selection = selectHostedReleaseAssetDependencyMode({
        enabled: true,
        resolveVendor: resolveHostedDependencyVendor,
      });
      assertEquals(selection, { dependencyMode: "immutable", vendorHttpImports: fakeVendor });
    });

    for (const [label, vendor] of [["missing", undefined], ["not a function", {}]] as const) {
      it(`gate on: throws a typed error when the vendor is ${label}`, () => {
        let thrown: unknown;
        try {
          selectHostedReleaseAssetDependencyMode({ enabled: true, resolveVendor: () => vendor });
        } catch (error) {
          thrown = error;
        }
        assert(thrown instanceof VeryfrontError);
        assertEquals(thrown.slug, "release-dependency-vendor-missing");
        assertEquals(thrown.category, "BUILD");
        assert(thrown.message.startsWith("release-dependency-vendor-missing: "));
        assert(thrown.message.includes(RELEASE_ASSET_HOSTED_DEPENDENCY_VENDORING_ENV_FLAG));
        assert(thrown.message.includes(RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT));
      });
    }
  });

  describe("runHostedReleaseAssetBuild", () => {
    it("gate off: runs in source mode and passes no vendor", async () => {
      register(RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT, fakeVendor);
      const seen: ReleaseAssetBuildInput[] = [];
      const metrics: MetricInput[] = [];

      await runHostedReleaseAssetBuild(hostedInput(makeClient([])), TEMP_DIR, {
        enabled: false,
        run: (input) => {
          seen.push(input);
          return Promise.resolve(READY);
        },
        record: (metric) => metrics.push(metric),
      });

      assertEquals(seen.length, 1);
      assertEquals(seen[0]!.dependencyMode, "source");
      assertEquals(Object.hasOwn(seen[0]!, "vendorHttpImports"), false);
      assertEquals(metrics.map((m) => [m.dependencyMode, m.outcome]), [["source", "success"]]);
    });

    it("gate on: runs in immutable mode with the registered vendor", async () => {
      register(RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT, fakeVendor);
      const seen: ReleaseAssetBuildInput[] = [];

      await runHostedReleaseAssetBuild(hostedInput(makeClient([])), TEMP_DIR, {
        enabled: true,
        run: (input) => {
          seen.push(input);
          return Promise.resolve(READY);
        },
        record: () => {},
      });

      assertEquals(seen.length, 1);
      assertEquals(seen[0]!.dependencyMode, "immutable");
      assertEquals(seen[0]!.vendorHttpImports, fakeVendor);
    });

    it("gate on without a vendor: throws typed, never starts the build, records the failure", async () => {
      const calls: string[] = [];
      const metrics: MetricInput[] = [];
      let ran = false;

      const error = await assertRejects(
        () =>
          runHostedReleaseAssetBuild(hostedInput(makeClient(calls)), TEMP_DIR, {
            enabled: true,
            now: () => 10,
            run: () => {
              ran = true;
              return Promise.resolve(READY);
            },
            record: (metric) => metrics.push(metric),
          }),
        VeryfrontError,
      );

      assert(error instanceof VeryfrontError);
      assertEquals(error.slug, "release-dependency-vendor-missing");
      assertEquals(ran, false);
      assertEquals(calls, []);
      assertEquals(metrics, [{
        dependencyMode: "immutable",
        outcome: "failure",
        durationMs: 0,
        failureCode: "release-dependency-vendor-missing",
      }]);
    });

    it("records the dependency count of the published manifest and the duration", async () => {
      let clock = 1_000;
      const metrics: MetricInput[] = [];

      await runHostedReleaseAssetBuild(hostedInput(makeClient([])), TEMP_DIR, {
        enabled: true,
        resolveVendor: () => fakeVendor,
        now: () => clock,
        run: async (input) => {
          clock += 42;
          await input.client.putReleaseAssetManifest("rel-uuid", {
            dependencies: { a: {}, b: {}, c: {} },
          });
          return READY;
        },
        record: (metric) => metrics.push(metric),
      });

      assertEquals(metrics, [{
        dependencyMode: "immutable",
        outcome: "success",
        durationMs: 42,
        dependencyCount: 3,
      }]);
    });

    it("forwards every client call to the caller's client", async () => {
      const calls: string[] = [];
      await runHostedReleaseAssetBuild(hostedInput(makeClient(calls)), TEMP_DIR, {
        enabled: false,
        run: async (input) => {
          await input.client.beginReleaseAssetManifestBuild("v");
          await input.client.listAllReleaseFiles("v");
          await input.client.uploadReleaseAsset("v", "h", "text/javascript", new Uint8Array());
          await input.client.compileProjectCss(new Set(), undefined, {
            config: {} as VeryfrontConfig,
          });
          await input.client.putReleaseAssetManifest("v", {});
          await input.client.reportReleaseAssetManifestState("v", "failed");
          return READY;
        },
        record: () => {},
      });
      assertEquals(calls, ["begin", "list", "upload", "css", "put", "report"]);
    });

    it("records a failed build result without a dependency count", async () => {
      const metrics: MetricInput[] = [];
      await runHostedReleaseAssetBuild(hostedInput(makeClient([])), TEMP_DIR, {
        enabled: false,
        now: () => 0,
        run: () =>
          Promise.resolve({
            ...READY,
            success: false,
            state: "failed",
            error: "coverage incomplete",
          }),
        record: (metric) => metrics.push(metric),
      });
      assertEquals(metrics, [{
        dependencyMode: "source",
        outcome: "failure",
        durationMs: 0,
        failureCode: "release-asset-build-failed",
      }]);
    });

    it("gate on: builds in source mode when the immutable build publishes nothing", async () => {
      const calls: string[] = [];
      const metrics: MetricInput[] = [];
      const seen: ReleaseAssetBuildInput[] = [];
      const result = await runHostedReleaseAssetBuild(hostedInput(makeClient(calls)), TEMP_DIR, {
        enabled: true,
        resolveVendor: () => fakeVendor,
        now: () => 0,
        run: async (input) => {
          seen.push(input);
          await input.client.beginReleaseAssetManifestBuild("v");
          if (input.dependencyMode === "source") {
            await input.client.putReleaseAssetManifest("v", { dependencies: {} });
            return READY;
          }
          await input.client.reportReleaseAssetManifestState("v", "failed", "graph_cycle");
          return { ...READY, success: false, state: "failed", error: "graph_cycle" };
        },
        record: (metric) => metrics.push(metric),
      });

      assertEquals(result, READY);
      assertEquals(seen.map((input) => input.dependencyMode), ["immutable", "source"]);
      assertEquals(Object.hasOwn(seen[1]!, "vendorHttpImports"), false);
      // One build for the API: begun once, and never reported as failed.
      assertEquals(calls, ["begin", "put"]);
      assertEquals(metrics, [{
        dependencyMode: "immutable",
        outcome: "fallback",
        durationMs: 0,
      }, {
        dependencyMode: "source",
        outcome: "success",
        durationMs: 0,
        dependencyCount: 0,
      }]);
    });

    it("gate on: a stored-asset lookup reaches the client and still allows a source build", async () => {
      const calls: string[] = [];
      const client: ReleaseAssetBuildClient = {
        ...makeClient(calls),
        lookupReleaseAssets: (version, hashes) => {
          calls.push(`lookup ${version} ${hashes.join()}`);
          return Promise.resolve(["a"]);
        },
      };
      const modes: string[] = [];
      const result = await runHostedReleaseAssetBuild(hostedInput(client), TEMP_DIR, {
        enabled: true,
        resolveVendor: () => fakeVendor,
        run: async (input) => {
          modes.push(input.dependencyMode);
          await input.client.beginReleaseAssetManifestBuild("v");
          assertEquals(await input.client.lookupReleaseAssets?.("v", ["a", "b"]), ["a"]);
          return input.dependencyMode === "source"
            ? READY
            : { ...READY, success: false, state: "failed", error: "graph_cycle" };
        },
        record: () => {},
      });

      assertEquals(result, READY);
      assertEquals(modes, ["immutable", "source"]);
      assertEquals(calls, ["begin", "lookup v a,b", "lookup v a,b"]);
    });

    it("gate on: reports the failure when the source build fails too", async () => {
      const calls: string[] = [];
      const result = await runHostedReleaseAssetBuild(hostedInput(makeClient(calls)), TEMP_DIR, {
        enabled: true,
        resolveVendor: () => fakeVendor,
        run: async (input) => {
          await input.client.beginReleaseAssetManifestBuild("v");
          await input.client.reportReleaseAssetManifestState("v", "failed", "broken page");
          return {
            ...READY,
            success: false,
            state: "failed",
            error: `${input.dependencyMode}: broken page`,
          };
        },
        record: () => {},
      });

      assertEquals(result.error, "source: broken page");
      assertEquals(calls, ["begin", "report"]);
    });

    it("gate on: does not build again once publication has started", async () => {
      const calls: string[] = [];
      const outcomes: string[] = [];
      let runs = 0;
      const result = await runHostedReleaseAssetBuild(hostedInput(makeClient(calls)), TEMP_DIR, {
        enabled: true,
        resolveVendor: () => fakeVendor,
        run: async (input) => {
          runs++;
          await input.client.beginReleaseAssetManifestBuild("v");
          await input.client.uploadReleaseAsset("v", "h", "text/javascript", new Uint8Array());
          await input.client.reportReleaseAssetManifestState("v", "failed", "upload rejected");
          return { ...READY, success: false, state: "failed", error: "upload rejected" };
        },
        record: (metric) => outcomes.push(metric.outcome),
      });

      assertEquals(result.success, false);
      assertEquals(runs, 1);
      assertEquals(outcomes, ["failure"]);
      assertEquals(calls, ["begin", "upload", "report"]);
    });

    it("records and rethrows an untyped error from the build", async () => {
      const metrics: MetricInput[] = [];
      await assertRejects(
        () =>
          runHostedReleaseAssetBuild(hostedInput(makeClient([])), TEMP_DIR, {
            enabled: false,
            now: () => 0,
            run: () => Promise.reject(new Error("boom")),
            record: (metric) => metrics.push(metric),
          }),
        Error,
        "boom",
      );
      assertEquals(metrics, [{
        dependencyMode: "source",
        outcome: "failure",
        durationMs: 0,
        failureCode: "release-asset-build-error",
      }]);
    });
  });
});
