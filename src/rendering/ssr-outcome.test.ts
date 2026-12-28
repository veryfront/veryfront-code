import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import { notFound, redirect } from "#veryfront/data/helpers.ts";
import {
  API_CLIENT_ERROR,
  BUILD_FAILED,
  FILE_NOT_FOUND,
  MODULE_NOT_FOUND,
  RENDER_ERROR,
  SERVICE_OVERLOADED,
} from "#veryfront/errors";
import type { SSRFailureOutcome } from "./ssr-outcome.ts";
import {
  errorBoundaryRendered,
  findSSRControlOutcome,
  isMissingProjectSourceError,
  isSSRBuildFailure,
  isSSRControlOutcome,
  resolveSSRControlOutcome,
  resolveSSRFailure,
} from "./ssr-outcome.ts";
import { attachDataResponseMetadata } from "#veryfront/data/response-metadata.ts";
import { createNotFoundLikeError } from "#veryfront/platform/adapters/fs/veryfront/read-operations-helpers.ts";

function assertSSRFailureOutcome(
  actual: SSRFailureOutcome,
  expected: SSRFailureOutcome,
  message?: string,
): void {
  switch (expected.kind) {
    case "not-found":
      assertEquals(actual, expected, message);
      return;
    case "redirect":
      assertEquals(actual, expected, message);
      return;
    case "app-router-error-boundary":
      if (actual.kind !== "app-router-error-boundary") {
        assertEquals(actual.kind, expected.kind, message);
        return;
      }
      assertEquals(actual.html, expected.html, message);
      assertStrictEquals(actual.error, expected.error, message);
      return;
    case "undeployed":
      if (actual.kind !== "undeployed") {
        assertEquals(actual.kind, expected.kind, message);
        return;
      }
      assertStrictEquals(actual.error, expected.error, message);
      return;
    case "overloaded":
      if (actual.kind !== "overloaded") {
        assertEquals(actual.kind, expected.kind, message);
        return;
      }
      assertEquals(actual.status, expected.status, message);
      assertStrictEquals(actual.error, expected.error, message);
      return;
    case "runtime":
      if (actual.kind !== "runtime") {
        assertEquals(actual.kind, expected.kind, message);
        return;
      }
      assertEquals(actual.exposure, expected.exposure, message);
      assertStrictEquals(actual.error, expected.error, message);
      return;
    case "server-error":
      if (actual.kind !== "server-error") {
        assertEquals(actual.kind, expected.kind, message);
        return;
      }
      assertEquals(actual.exposure, expected.exposure, message);
      assertStrictEquals(actual.error, expected.error, message);
      return;
  }
}

describe("ssr-outcome.ts", () => {
  it("reports the original boundary failure instead of the rendered-response signal", () => {
    const original = new TypeError("page failed");
    const html = "<!doctype html><html><body>boundary</body></html>";
    const signal = errorBoundaryRendered(html, "hash", original);
    assertSSRFailureOutcome(resolveSSRFailure(signal, { isLocalProject: false }), {
      kind: "app-router-error-boundary",
      html,
      error: original,
    });
  });

  it("normalizes non-Error page throws without reporting the boundary signal", () => {
    const signal = errorBoundaryRendered("boundary", "hash", "page failed");
    const outcome = resolveSSRFailure(signal, { isLocalProject: false });
    if (outcome.kind !== "app-router-error-boundary") throw new Error("Expected boundary");
    assertEquals(outcome.error.message, "page failed");
  });

  it("keeps a null-prototype page throw from replacing the boundary response", () => {
    const signal = errorBoundaryRendered("boundary", "hash", Object.create(null));
    const outcome = resolveSSRFailure(signal, { isLocalProject: false });
    assertEquals(outcome.kind, "app-router-error-boundary");
  });

  describe("findSSRControlOutcome", () => {
    it("finds a branded redirect through cause and AggregateError nodes", () => {
      const wrapped = new AggregateError([
        new Error("other"),
        new Error("wrapped", { cause: redirect("/login", true) }),
      ]);

      assertEquals(findSSRControlOutcome(wrapped), {
        kind: "redirect",
        location: "/login",
        permanent: true,
      });
    });

    it("rejects an unbranded redirect-shaped value", () => {
      assertEquals(
        findSSRControlOutcome({
          redirect: { destination: "/login", permanent: false },
        }),
        null,
      );
    });

    it("terminates on cyclic error graphs", () => {
      const cyclic: { cause?: unknown } = {};
      cyclic.cause = cyclic;

      assertEquals(findSSRControlOutcome(cyclic), null);
    });

    it("normalizes a branded notFound result", () => {
      assertEquals(findSSRControlOutcome(notFound()), { kind: "not-found" });
    });
  });

  describe("isSSRControlOutcome", () => {
    it("returns true only when the graph contains a branded control result", () => {
      assertEquals(isSSRControlOutcome(new Error("wrapped", { cause: notFound() })), true);
      assertEquals(isSSRControlOutcome({ notFound: true }), false);
    });
  });

  describe("resolveSSRControlOutcome", () => {
    it("recognises the routing brands the render pipeline raises", () => {
      assertEquals(
        resolveSSRControlOutcome(
          attachDataResponseMetadata(
            FILE_NOT_FOUND.create({ detail: "Page not found: x" }),
            {
              headers: { "x-missing-reason": "gone" },
              cookies: [{ name: "visited-missing", value: "1", path: "/" }],
            },
          ),
        ),
        {
          kind: "not-found",
          headers: { "x-missing-reason": "gone" },
          cookies: [{ name: "visited-missing", value: "1", path: "/" }],
        },
      );
      assertEquals(
        resolveSSRControlOutcome(
          attachDataResponseMetadata(
            RENDER_ERROR.create({
              detail: "Redirect to /login",
              context: { redirect: { destination: "/login", permanent: true } },
            }),
            {
              headers: { "x-auth-result": "signed-in" },
              cookies: [{ name: "session", value: "abc", path: "/" }],
            },
          ),
        ),
        {
          kind: "redirect",
          location: "/login",
          permanent: true,
          headers: { "x-auth-result": "signed-in" },
          cookies: [{ name: "session", value: "abc", path: "/" }],
        },
      );
      assertEquals(resolveSSRControlOutcome(notFound()), { kind: "not-found" });
      assertEquals(
        resolveSSRControlOutcome(new Error("wrapped", { cause: redirect("/login") })),
        { kind: "redirect", location: "/login", permanent: false },
      );
    });

    it("reads no routing decision out of message text or plain shape", () => {
      assertEquals(resolveSSRControlOutcome(new Error("Page not found")), null);
      assertEquals(resolveSSRControlOutcome(new Error("upstream said 404")), null);
      assertEquals(resolveSSRControlOutcome(new Error("no page matched")), null);
      assertEquals(resolveSSRControlOutcome({ notFound: true }), null);
      assertEquals(
        resolveSSRControlOutcome({ redirect: { destination: "/login" } }),
        null,
      );
    });

    it("returns null for a render-error with no redirect or a non-string destination", () => {
      assertEquals(
        resolveSSRControlOutcome(RENDER_ERROR.create({ detail: "boom" })),
        null,
      );
      assertEquals(
        resolveSSRControlOutcome(
          RENDER_ERROR.create({ detail: "x", context: { redirect: { permanent: true } } }),
        ),
        null,
        "a redirect context without a destination must not become a redirect outcome",
      );
      assertEquals(
        resolveSSRControlOutcome(
          RENDER_ERROR.create({
            detail: "x",
            context: { redirect: { destination: 302, permanent: false } },
          }),
        ),
        null,
        "a non-string redirect destination must not become a redirect outcome",
      );
    });
  });

  describe("isSSRBuildFailure", () => {
    it("is true for compile and module-resolution categories", () => {
      assertEquals(isSSRBuildFailure(BUILD_FAILED.create({ detail: "compile failed" })), true);
      assertEquals(
        isSSRBuildFailure(MODULE_NOT_FOUND.create({ detail: "missing import" })),
        true,
      );
    });

    it("is true for a render-error flagged at the point of load failure", () => {
      assertEquals(
        isSSRBuildFailure(
          RENDER_ERROR.create({
            detail: "Critical page module(s) failed to load",
            context: { buildFailure: true },
          }),
        ),
        true,
      );
    });

    it("is false for a module that ran and threw, and for plain errors", () => {
      // Failing to load is not evidence on its own: a module that compiled and
      // threw at module scope also fails to load, and the project's own error
      // page should present that.
      assertEquals(
        isSSRBuildFailure(
          RENDER_ERROR.create({
            detail: "Critical page module(s) failed to load",
            context: { buildFailure: false },
          }),
        ),
        false,
      );
      assertEquals(isSSRBuildFailure(new Error("intentional test error")), false);
      assertEquals(isSSRBuildFailure(undefined), false);
    });
  });

  describe("resolveSSRFailure", () => {
    it("classifies known SSR failures into semantic outcomes", () => {
      const genericLocal = new Error("local render failed");
      const genericProduction = new Error("production render failed");
      const boundaryError = Object.assign(new Error("boundary rendered"), {
        errorBoundaryHtml: "<!doctype html><html><body>boundary</body></html>",
      });
      const overloaded = SERVICE_OVERLOADED.create({
        detail: "queue is full",
        status: 429,
      });
      const undeployedError = API_CLIENT_ERROR.create({
        detail: "missing files",
        status: 404,
        context: {
          details: { url: "/api/projects/p1/environments/production/files" },
        },
      });
      const branchFileListError = API_CLIENT_ERROR.create({
        detail: "missing files",
        status: 404,
        context: {
          details: { url: "/api/projects/p1/branches/main/files" },
        },
      });
      const fileMemberError = API_CLIENT_ERROR.create({
        detail: "missing file",
        status: 404,
        context: {
          details: { url: "/api/projects/p1/environments/production/files/app/page.tsx" },
        },
      });
      const fileListServerError = API_CLIENT_ERROR.create({
        detail: "file list failed",
        status: 500,
        context: {
          details: { url: "/api/projects/p1/environments/production/files" },
        },
      });
      const unscopedFileListError = API_CLIENT_ERROR.create({
        detail: "missing files",
        status: 404,
        context: {
          details: { url: "/api/projects/p1/files" },
        },
      });
      const assetsListError = API_CLIENT_ERROR.create({
        detail: "missing assets",
        status: 404,
        context: {
          details: { url: "/api/projects/p1/environments/production/assets" },
        },
      });
      const redirectError = RENDER_ERROR.create({
        detail: "redirect",
        context: {
          redirect: {
            destination: "/login",
            permanent: true,
          },
        },
      });

      const cases = [
        {
          name: "file-not-found",
          error: FILE_NOT_FOUND.create({ detail: "missing page" }),
          context: { isLocalProject: false },
          want: { kind: "not-found" } satisfies SSRFailureOutcome,
        },
        {
          name: "undeployed release file list",
          error: undeployedError,
          context: { isLocalProject: false },
          want: { kind: "undeployed", error: undeployedError } satisfies SSRFailureOutcome,
        },
        {
          name: "render redirect context",
          error: redirectError,
          context: { isLocalProject: false },
          want: {
            kind: "redirect",
            location: "/login",
            permanent: true,
          } satisfies SSRFailureOutcome,
        },
        {
          name: "service overloaded",
          error: overloaded,
          context: { isLocalProject: true },
          want: { kind: "overloaded", status: 429, error: overloaded } satisfies SSRFailureOutcome,
        },
        {
          name: "generic local runtime",
          error: genericLocal,
          context: { isLocalProject: true },
          want: {
            kind: "runtime",
            exposure: "development-overlay",
            error: genericLocal,
          } satisfies SSRFailureOutcome,
        },
        {
          name: "generic production server error",
          error: genericProduction,
          context: { isLocalProject: false },
          want: {
            kind: "server-error",
            exposure: "generic",
            error: genericProduction,
          } satisfies SSRFailureOutcome,
        },
        {
          name: "undeployed branch file list",
          error: branchFileListError,
          context: { isLocalProject: false },
          want: { kind: "undeployed", error: branchFileListError } satisfies SSRFailureOutcome,
        },
        {
          name: "file member 404 inside a live release",
          error: fileMemberError,
          context: { isLocalProject: false },
          want: {
            kind: "server-error",
            exposure: "generic",
            error: fileMemberError,
          } satisfies SSRFailureOutcome,
        },
        {
          name: "file list server error",
          error: fileListServerError,
          context: { isLocalProject: false },
          want: {
            kind: "server-error",
            exposure: "generic",
            error: fileListServerError,
          } satisfies SSRFailureOutcome,
        },
        {
          name: "unscoped file list 404",
          error: unscopedFileListError,
          context: { isLocalProject: false },
          want: {
            kind: "server-error",
            exposure: "generic",
            error: unscopedFileListError,
          } satisfies SSRFailureOutcome,
        },
        {
          name: "release assets 404",
          error: assetsListError,
          context: { isLocalProject: false },
          want: {
            kind: "server-error",
            exposure: "generic",
            error: assetsListError,
          } satisfies SSRFailureOutcome,
        },
        {
          name: "app-router error boundary",
          error: boundaryError,
          context: { isLocalProject: true },
          want: {
            kind: "app-router-error-boundary",
            html: "<!doctype html><html><body>boundary</body></html>",
            error: boundaryError,
          } satisfies SSRFailureOutcome,
        },
      ] as const;

      for (const testCase of cases) {
        assertSSRFailureOutcome(
          resolveSSRFailure(testCase.error, testCase.context),
          testCase.want,
          testCase.name,
        );
      }
    });

    it("does not treat every file-not-found as an absent project source", () => {
      // `file-not-found` is raised in-tree for conditions that are not an
      // absent source: http-cache raises it when a bundle write reports success
      // and the file still is not there, and discovery/transpiler folds EACCES
      // and EIO into it. Routing those to 404 would hide a real fault behind a
      // status nothing alerts on -- the exact inversion this PR exists to stop.
      const invariantViolation = FILE_NOT_FOUND.create({
        detail: "[HTTP-CACHE] INVARIANT VIOLATION: File write succeeded but file does not exist",
      });

      assertEquals(
        isMissingProjectSourceError(invariantViolation),
        false,
        "an infrastructure fault must not be read as a deleted release",
      );
      assertEquals(
        isMissingProjectSourceError(createNotFoundLikeError("app/layout.tsx")),
        true,
        "the filesystem adapter's own absence error still qualifies",
      );
    });

    it("reads the ENOENT marker as an own data property only", () => {
      // Pins the shape of the check, not just its answer. A plain
      // `error.code === "ENOENT"` passes every other assertion in this file
      // while accepting an accessor and an inherited value, so without this the
      // narrowing could be "simplified" away and CI would stay green.
      const withGetter = FILE_NOT_FOUND.create({ detail: "accessor" });
      Object.defineProperty(withGetter, "code", { get: () => "ENOENT" });

      const proto = Object.assign(FILE_NOT_FOUND.create({ detail: "proto" }), {
        code: "ENOENT",
      });
      const inherited = Object.create(proto);

      assertEquals(
        isMissingProjectSourceError(withGetter),
        false,
        "an accessor must not stand in for the marker, and must not be invoked",
      );
      assertEquals(
        isMissingProjectSourceError(inherited),
        false,
        "an inherited marker is not this error's own",
      );
      assertEquals(
        isMissingProjectSourceError(proto),
        true,
        "an own data property is the shape the adapter writes",
      );
    });

    it("keeps a layout that exists but throws a server error", () => {
      // The regression guard for the file-not-found branch above: only the
      // framework's own absence error becomes a 404. Project code that loaded
      // and then threw is still a fault, including when its message names a
      // missing file or it sets ENOENT itself.
      const thrown = new Error("404 Not Found: app/layout.tsx");
      const enoent = Object.assign(new Error("Cannot read properties of undefined"), {
        code: "ENOENT",
      });

      assertSSRFailureOutcome(
        resolveSSRFailure(thrown, { isLocalProject: false }),
        { kind: "server-error", exposure: "generic", error: thrown },
        "message text must never be read as a routing decision",
      );
      assertSSRFailureOutcome(
        resolveSSRFailure(enoent, { isLocalProject: false }),
        { kind: "server-error", exposure: "generic", error: enoent },
        "an unbranded ENOENT is not the framework's absence error",
      );
    });

    it("defaults service-overloaded to 503 when the error has no status", () => {
      const overloaded = SERVICE_OVERLOADED.create({ detail: "queue is full" });
      Object.assign(overloaded, { status: undefined });

      const outcome = resolveSSRFailure(overloaded, { isLocalProject: true });

      assertSSRFailureOutcome(outcome, {
        kind: "overloaded",
        status: 503,
        error: overloaded,
      });
    });

    it("classifies a shared worker pool refusal as an overload", () => {
      const limit = new WorkerPoolLimitError("pool_queue_full", "pool queue is full");

      const outcome = resolveSSRFailure(limit, { isLocalProject: false });

      assertSSRFailureOutcome(outcome, { kind: "overloaded", status: 503, error: limit });
    });

    it("classifies the request that overran its wall-time budget as a 504 refusal", () => {
      const overran = new WorkerPoolLimitError(
        "wall_time_budget",
        "Request exceeded its wall-time budget",
        "overran",
      );

      const outcome = resolveSSRFailure(overran, { isLocalProject: false });

      assertSSRFailureOutcome(outcome, { kind: "overloaded", status: 504, error: overran });
    });

    it("classifies a replaced project worker as a retryable 503 refusal", () => {
      for (const reason of ["wall_time_budget", "memory_budget", "cpu_budget"] as const) {
        const restarted = new WorkerPoolLimitError(reason, "the worker was replaced");

        const outcome = resolveSSRFailure(restarted, { isLocalProject: true });

        assertSSRFailureOutcome(outcome, { kind: "overloaded", status: 503, error: restarted });
      }
    });

    it("prefers app-router boundary HTML over a wrapped branded control result", () => {
      const error = Object.assign(new Error("boundary rendered", { cause: notFound() }), {
        errorBoundaryHtml: "<!doctype html><html><body>boundary wins</body></html>",
      });

      assertSSRFailureOutcome(resolveSSRFailure(error, { isLocalProject: false }), {
        kind: "app-router-error-boundary",
        html: "<!doctype html><html><body>boundary wins</body></html>",
        error,
      });
    });

    it("prefers a wrapped branded control result over VeryfrontError category handling", () => {
      const error = FILE_NOT_FOUND.create({
        detail: "missing page",
        cause: redirect("/preferred", false),
      });

      assertSSRFailureOutcome(resolveSSRFailure(error, { isLocalProject: false }), {
        kind: "redirect",
        location: "/preferred",
        permanent: false,
      });
    });

    it("prefers service overload classification over local runtime fallback", () => {
      const error = SERVICE_OVERLOADED.create({ detail: "queue is full" });

      assertSSRFailureOutcome(resolveSSRFailure(error, { isLocalProject: true }), {
        kind: "overloaded",
        status: 503,
        error,
      });
    });
  });
});
