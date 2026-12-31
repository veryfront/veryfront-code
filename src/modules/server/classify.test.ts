import "#veryfront/schemas/_test-setup.ts";
/**
 * classify.ts unit tests
 *
 * Table-driven tests over every URL pattern that classifyModuleRequest
 * recognises, plus rejection of non-module URLs.
 *
 * @module modules/server/classify.test
 */

import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { classifyModuleRequest } from "./classify.ts";

function url(pathname: string, host = "localhost:3000"): URL {
  return new URL(`http://${host}${pathname}`);
}

describe("classifyModuleRequest", () => {
  describe("not-module", () => {
    for (
      const pathname of [
        "/",
        "/api/data",
        "/pages/index",
        "/_vf_mod",
        "/_veryfront/mod",
        "/vf_modules/page.js",
      ]
    ) {
      it(`returns not-module for ${pathname}`, () => {
        const result = classifyModuleRequest(url(pathname));
        assertEquals(result.kind, "not-module");
      });
    }
  });

  describe("snippet", () => {
    it("classifies /_vf_modules/_snippets/<hash>.js as snippet", () => {
      const result = classifyModuleRequest(
        url("/_vf_modules/_snippets/abc123def456.js"),
      );
      assertEquals(result.kind, "snippet");
      if (result.kind === "snippet") {
        assertEquals(result.hash, "abc123def456");
      }
    });

    it("classifies full hex hash in snippet URL", () => {
      const hash = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
      const result = classifyModuleRequest(url(`/_vf_modules/_snippets/${hash}.js`));
      assertEquals(result.kind, "snippet");
      if (result.kind === "snippet") {
        assertEquals(result.hash, hash);
      }
    });

    it("rejects a reserved snippet path without a .js extension", () => {
      for (
        const pathname of [
          "/_vf_modules/_snippets",
          "/_vf_modules/_snippets/abc123.ts",
        ]
      ) {
        assertEquals(classifyModuleRequest(url(pathname)), {
          kind: "invalid-module",
          namespace: "snippet",
        });
      }
    });
    it("rejects trailing content after the snippet module", () => {
      const result = classifyModuleRequest(
        url("/_vf_modules/_snippets/abc123.js/extra"),
      );
      assertEquals(result, { kind: "invalid-module", namespace: "snippet" });
    });
  });

  describe("reserved cross-project namespace", () => {
    it("refuses every address in the namespace", () => {
      for (
        const pathname of [
          "/_vf_modules/_cross",
          "/_vf_modules/_cross/my-project/@/components/Button.js",
          "/_vf_modules/_cross/my-project@1.2.3/@/components/Button.js",
          "/_vf_modules/_cross/demo@%5e1.0.0/@/lib/utils.js",
          "/_vf_modules/_cross/demo_project/@/index.js",
          "/_vf_modules/_cross/demo/@/",
        ]
      ) {
        assertEquals(
          classifyModuleRequest(url(pathname)),
          { kind: "invalid-module", namespace: "cross-project" },
          pathname,
        );
      }
    });

    it("does not treat a lookalike prefix as the namespace", () => {
      assertEquals(classifyModuleRequest(url("/_vf_modules/_crossing/a.js")).kind, "dev-module");
    });
  });

  describe("dev-module", () => {
    for (
      const pathname of [
        "/_vf_modules/components/Button.js",
        "/_vf_modules/_veryfront/utils/index.js",
        "/_veryfront/modules/lib/utils.ts",
        "/_vf_modules/_dnt.shims.js",
        "/_vf_modules/page.tsx",
      ]
    ) {
      it(`classifies ${pathname} as dev-module`, () => {
        const result = classifyModuleRequest(url(pathname));
        assertEquals(result.kind, "dev-module");
      });
    }

    it("classifies /_vf_modules/ with query params as dev-module", () => {
      const result = classifyModuleRequest(url("/_vf_modules/file.tsx?t=123&ssr=true"));
      assertEquals(result.kind, "dev-module");
    });
  });

  describe("precedence", () => {
    it("snippet prefix takes priority over dev-module", () => {
      const result = classifyModuleRequest(url("/_vf_modules/_snippets/deadbeef.js"));
      assertEquals(result.kind, "snippet");
    });
  });
});
