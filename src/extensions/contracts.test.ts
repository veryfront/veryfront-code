import "#veryfront/schemas/_test-setup.ts";
/**
 * Tests for the contract registry.
 *
 * @module extensions/contracts.test
 */

import { VeryfrontError } from "#veryfront/errors/types.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { register, reset, resolve, tryResolve, unregister } from "./contracts.ts";
import {
  currentInstallTarget,
  formatInstallCommandFor,
  type ProjectInstallTargetDetector,
  runtimeInstallTarget,
  setProjectInstallTargetDetector,
} from "./install-target.ts";

describe("extensions/contracts", () => {
  let previousDetector: ProjectInstallTargetDetector | undefined;

  beforeEach(() => {
    // Pin the client so these tests do not depend on the repo's manifests.
    previousDetector = setProjectInstallTargetDetector(() => "deno");
  });

  afterEach(() => {
    reset();
    setProjectInstallTargetDetector(previousDetector);
  });

  describe("resolve()", () => {
    it("returns registered implementation", () => {
      const impl = { run: () => "ok" };
      register("Bundler", impl);
      assertEquals(resolve("Bundler"), impl);
    });

    it("throws MissingExtensionError for unregistered contract", () => {
      const error = assertThrows(
        () => resolve("UnknownContract"),
        VeryfrontError,
        'Missing extension for contract "UnknownContract"',
        "resolve must raise the registry missing-extension error",
      ) as VeryfrontError;
      assertEquals(
        error.slug,
        "missing-extension",
        "resolve must raise the registry missing-extension error",
      );
      assertEquals(error.status, 500, "missing extension must map to 500");
      assertEquals(
        error.category,
        "RUNTIME",
        "missing extension must stay in the RUNTIME category",
      );
      assertEquals(
        error.detail,
        undefined,
        "a contract without a recommendation must not carry an install detail",
      );
    });

    it("includes recommendation in error message when available", () => {
      const error = assertThrows(
        () => resolve("Bundler"),
        VeryfrontError,
        "deno add npm:@veryfront/ext-bundler-esbuild",
        "a recommended contract must still raise the registry missing-extension error",
      ) as VeryfrontError;
      assertEquals(
        error.slug,
        "missing-extension",
        "a recommended contract must keep the missing-extension slug",
      );
      assertEquals(
        error.detail,
        "Install it with: deno add npm:@veryfront/ext-bundler-esbuild",
        "detail must name the package to install",
      );
    });

    it("recommends first-party asset engine extensions", () => {
      for (
        const [contract, packageName] of [
          ["CSSOptimizationEngine", "@veryfront/ext-css-lightning"],
          ["CSSPurgingEngine", "@veryfront/ext-css-purgecss"],
          ["ImageOptimizationEngine", "@veryfront/ext-image-sharp"],
        ] as const
      ) {
        assertThrows(
          () => resolve(contract),
          Error,
          `deno add npm:${packageName}`,
        );
      }
    });

    it("names npm in an npm project, not deno add", () => {
      // A plain Node script that imports defineSchema from veryfront/schemas
      // in an npm project must not be told to run a Deno command.
      setProjectInstallTargetDetector(() => "npm");
      const error = assertThrows(
        () => resolve("SchemaValidator"),
        VeryfrontError,
        'Missing extension for contract "SchemaValidator". Install it with: npm install @veryfront/ext-schema-zod',
      ) as VeryfrontError;
      assertEquals(error.detail, "Install it with: npm install @veryfront/ext-schema-zod");
    });

    it("names the project's pnpm, Yarn, or Bun client", () => {
      for (
        const [client, command] of [
          ["pnpm", "pnpm add @veryfront/ext-schema-zod"],
          ["yarn", "yarn add @veryfront/ext-schema-zod"],
          ["bun", "bun add @veryfront/ext-schema-zod"],
        ] as const
      ) {
        setProjectInstallTargetDetector(() => client);
        assertThrows(() => resolve("SchemaValidator"), VeryfrontError, command);
      }
    });

    it("falls back to the runtime's client when no project detector is installed", () => {
      // The browser-safe schemas entry never loads the manifest detector.
      // The suite runs on Deno, Node and Bun, so the runtime is pinned where a
      // literal is asserted and computed where the live runtime decides.
      setProjectInstallTargetDetector(undefined);
      assertEquals(currentInstallTarget(), runtimeInstallTarget());
      assertEquals(
        formatInstallCommandFor("@veryfront/ext-schema-zod", runtimeInstallTarget("node")),
        "npm install @veryfront/ext-schema-zod",
      );
      assertThrows(
        () => resolve("SchemaValidator"),
        VeryfrontError,
        `Install it with: ${
          formatInstallCommandFor("@veryfront/ext-schema-zod", runtimeInstallTarget())
        }`,
      );
    });
  });

  describe("tryResolve()", () => {
    it("returns registered implementation", () => {
      const impl = { query: () => [] };
      register("DatabaseClient", impl);
      assertEquals(tryResolve("DatabaseClient"), impl);
    });

    it("returns undefined for unregistered contract", () => {
      assertEquals(tryResolve("Nonexistent"), undefined);
    });
  });

  describe("register()", () => {
    it("overwrites previous registration", () => {
      register("CSSProcessor", { v: 1 });
      register("CSSProcessor", { v: 2 });
      assertEquals(resolve<{ v: number }>("CSSProcessor").v, 2);
    });

    it("rejects ambiguous names and undefined implementations", () => {
      assertThrows(
        () => register(" Contract", {}),
        TypeError,
        "non-empty canonical string",
      );
      assertThrows(
        () => register("UndefinedContract", undefined),
        TypeError,
        "must not be undefined",
      );
      assertEquals(tryResolve("UndefinedContract"), undefined);
    });
  });

  describe("unregister()", () => {
    it("removes one registration", () => {
      register("Bundler", {});
      register("CacheStore", {});
      unregister("Bundler");
      assertEquals(tryResolve("Bundler"), undefined);
      assertEquals(tryResolve("CacheStore"), {});
    });
  });

  describe("reset()", () => {
    it("clears all registrations", () => {
      register("Bundler", {});
      register("CacheStore", {});
      reset();
      assertEquals(tryResolve("Bundler"), undefined);
      assertEquals(tryResolve("CacheStore"), undefined);
    });
  });
});
