import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolExecutionContext } from "#veryfront/tool";
import {
  bindToolExecutionIdentityContext,
  normalizeToolExecutionProjectId,
  resolveToolExecutionAuthToken,
  resolveToolExecutionIdentity,
  resolveToolExecutionProjectId,
} from "./tool-execution-identity.ts";

const ctx = (value: Record<PropertyKey, unknown>) => value as ToolExecutionContext;

function withAccessor(property: string): { context: ToolExecutionContext; invoked: () => boolean } {
  let invoked = false;
  const context = Object.defineProperty({}, property, {
    enumerable: true,
    get() {
      invoked = true;
      return "value";
    },
  }) as ToolExecutionContext;
  return { context, invoked: () => invoked };
}

describe("agent/runtime/tool-execution-identity", () => {
  describe("resolveToolExecutionAuthToken", () => {
    it("uses the context token when the context owns one", () => {
      assertEquals(resolveToolExecutionAuthToken(ctx({ authToken: "ctx" }), "fallback", "Tool"), {
        authToken: "ctx",
        fromContext: true,
      });
    });

    it("falls back only when the context has no own token", () => {
      for (const context of [undefined, ctx({}), Object.create({ authToken: "inherited" })]) {
        assertEquals(resolveToolExecutionAuthToken(context, "fallback", "Tool"), {
          authToken: "fallback",
          fromContext: false,
        });
      }
    });

    it("does not fall back when the context token is invalid", () => {
      for (
        const authToken of ["", " padded", "has space", "tab\t", "é", 42, null, "x".repeat(16_385)]
      ) {
        assertThrows(
          () => resolveToolExecutionAuthToken(ctx({ authToken }), "fallback", "Tool"),
          TypeError,
          "Tool authToken is invalid",
        );
      }
    });

    it("refuses an invalid fallback token", () => {
      assertThrows(
        () => resolveToolExecutionAuthToken(undefined, "", "Tool"),
        TypeError,
        "Tool authToken is invalid",
      );
    });

    it("refuses an accessor token without invoking it", () => {
      const { context, invoked } = withAccessor("authToken");
      assertThrows(
        () => resolveToolExecutionAuthToken(context, "fallback", "Tool"),
        TypeError,
        "Tool authToken is unreadable",
      );
      assertEquals(invoked(), false);
    });

    it("refuses a context whose descriptor cannot be read", () => {
      const context = new Proxy({}, {
        getOwnPropertyDescriptor() {
          throw new Error("trap");
        },
      }) as ToolExecutionContext;
      assertThrows(
        () => resolveToolExecutionAuthToken(context, "fallback", "Tool"),
        TypeError,
        "Tool authToken is unreadable",
      );
    });
  });

  describe("resolveToolExecutionProjectId", () => {
    it("uses the fallback only without a context", () => {
      assertEquals(resolveToolExecutionProjectId(undefined, () => "p1", "Tool"), "p1");
      assertEquals(resolveToolExecutionProjectId(undefined, undefined, "Tool"), null);
      assertEquals(resolveToolExecutionProjectId(ctx({}), () => "p1", "Tool"), null);
    });

    it("reads an own project id and validates it", () => {
      assertEquals(
        resolveToolExecutionProjectId(ctx({ projectId: "p2" }), undefined, "Tool"),
        "p2",
      );
      assertEquals(
        resolveToolExecutionProjectId(ctx({ projectId: null }), undefined, "Tool"),
        null,
      );
      assertThrows(
        () => resolveToolExecutionProjectId(ctx({ projectId: " p2" }), undefined, "Tool"),
        TypeError,
        "Tool projectId is invalid",
      );
    });

    it("refuses an accessor project id without invoking it", () => {
      const { context, invoked } = withAccessor("projectId");
      assertThrows(
        () => resolveToolExecutionProjectId(context, undefined, "Tool"),
        TypeError,
        "Tool projectId is unreadable",
      );
      assertEquals(invoked(), false);
    });
  });

  describe("resolveToolExecutionIdentity", () => {
    it("takes token and project together from the context", () => {
      assertEquals(
        resolveToolExecutionIdentity(
          ctx({ authToken: "ctx", projectId: "ctx-project" }),
          "fallback",
          () => "fallback-project",
          "Tool",
        ),
        { authToken: "ctx", projectId: "ctx-project" },
      );
    });

    it("treats a context token without a project as projectless", () => {
      assertEquals(
        resolveToolExecutionIdentity(
          ctx({ authToken: "ctx" }),
          "fallback",
          () => "fallback-project",
          "Tool",
        ),
        { authToken: "ctx", projectId: null },
      );
    });

    it("never mixes a context project with the fallback token", () => {
      assertEquals(
        resolveToolExecutionIdentity(
          ctx({ projectId: "ctx-project" }),
          "fallback",
          () => "fallback-project",
          "Tool",
        ),
        { authToken: "fallback", projectId: "fallback-project" },
      );
    });
  });

  describe("normalizeToolExecutionProjectId", () => {
    it("accepts absent and canonical ids and refuses the rest", () => {
      assertEquals(normalizeToolExecutionProjectId(undefined, "Tool"), null);
      assertEquals(normalizeToolExecutionProjectId(null, "Tool"), null);
      assertEquals(normalizeToolExecutionProjectId("p1", "Tool"), "p1");
      for (const value of ["", "p1 ", "p\n1", 7, {}]) {
        assertThrows(
          () => normalizeToolExecutionProjectId(value, "Tool"),
          TypeError,
          "Tool projectId is invalid",
        );
      }
    });
  });

  describe("bindToolExecutionIdentityContext", () => {
    it("returns undefined without a context", () => {
      assertEquals(
        bindToolExecutionIdentityContext(undefined, { authToken: "t", projectId: null }, "Tool"),
        undefined,
      );
    });

    it("copies own data, drops accessors and binds the confirmed identity", () => {
      let invoked = false;
      const symbol = Symbol("key");
      const context = Object.defineProperty(
        { toolCallId: "call-1", authToken: "old", projectId: "old-project", [symbol]: 1 },
        "derived",
        {
          enumerable: true,
          get() {
            invoked = true;
            return "x";
          },
        },
      ) as ToolExecutionContext;

      const bound = bindToolExecutionIdentityContext(
        context,
        { authToken: "new", projectId: "new-project" },
        "Tool",
      ) as Record<PropertyKey, unknown>;

      assertEquals(bound.toolCallId, "call-1");
      assertEquals(bound[symbol], 1);
      assertEquals(bound.authToken, "new");
      assertEquals(bound.projectId, "new-project");
      assertEquals(Object.hasOwn(bound, "derived"), false);
      assertEquals(invoked, false);
    });

    it("removes a context project when the confirmed identity is projectless", () => {
      const bound = bindToolExecutionIdentityContext(
        ctx({ authToken: "old", projectId: "old-project" }),
        { authToken: "new", projectId: null },
        "Tool",
      ) as Record<string, unknown>;
      assertEquals(bound, { authToken: "new" });
    });

    it("refuses a context whose keys cannot be read", () => {
      const context = new Proxy({}, {
        ownKeys() {
          throw new Error("trap");
        },
      }) as ToolExecutionContext;
      assertThrows(
        () =>
          bindToolExecutionIdentityContext(context, { authToken: "t", projectId: null }, "Tool"),
        TypeError,
        "Tool is unreadable",
      );
    });
  });
});
