import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import {
  controlPlaneRunIdFromPath,
  controlPlaneRunRouteTemplate,
  isProjectRunExecutionRoute,
} from "./control-plane-routes.ts";

describe("controlPlaneRunIdFromPath", () => {
  it("reads the run id from every signed run operation route", () => {
    for (const operation of ["execute", "stream", "resume"]) {
      assertEquals(
        controlPlaneRunIdFromPath("POST", `/api/control-plane/runs/run_1/${operation}`),
        "run_1",
      );
    }
    assertEquals(controlPlaneRunIdFromPath("delete", "/api/control-plane/runs/run_1"), "run_1");
  });

  it("returns undefined for a method and path pair no run handler serves", () => {
    assertEquals(
      controlPlaneRunIdFromPath("GET", "/api/control-plane/runs/run_1/stream"),
      undefined,
    );
    assertEquals(controlPlaneRunIdFromPath("POST", "/api/control-plane/runs/run_1"), undefined);
    assertEquals(
      controlPlaneRunIdFromPath("POST", "/api/control-plane/runs/run_1/logs"),
      undefined,
    );
    assertEquals(controlPlaneRunIdFromPath("POST", "/api/control-plane/agents/list"), undefined);
  });
});

describe("controlPlaneRunRouteTemplate", () => {
  it("replaces the run id of every run route with the template placeholder", () => {
    for (const operation of ["execute", "stream", "resume"]) {
      assertEquals(
        controlPlaneRunRouteTemplate(
          `/api/control-plane/runs/1a1c8daa-09a0-4d09-a561-dcc9660c9cbf/${operation}`,
        ),
        `/api/control-plane/runs/:runId/${operation}`,
      );
    }
    assertEquals(
      controlPlaneRunRouteTemplate("/api/control-plane/runs/1a1c8daa-09a0-4d09-a561-dcc9660c9cbf"),
      "/api/control-plane/runs/:runId",
    );
  });

  it("collapses every run onto one template", () => {
    const templates = new Set(
      ["run_1", "run_2", "1a1c8daa-09a0-4d09-a561-dcc9660c9cbf"].map((runId) =>
        controlPlaneRunRouteTemplate(`/api/control-plane/runs/${runId}/execute`)
      ),
    );
    assertEquals([...templates], ["/api/control-plane/runs/:runId/execute"]);
  });

  it("keeps a path that addresses no run route", () => {
    for (
      const pathname of [
        "/",
        "/blog/articles/nodejs-docker-best-practices",
        "/api/control-plane/agents/list",
        "/api/control-plane/runs/run_1/logs",
        "/api/control-plane/runs",
      ]
    ) {
      assertEquals(controlPlaneRunRouteTemplate(pathname), pathname);
    }
  });

  it("keeps an already templated path unchanged", () => {
    assertEquals(
      controlPlaneRunRouteTemplate("/api/control-plane/runs/:runId/execute"),
      "/api/control-plane/runs/:runId/execute",
    );
  });
});

describe("isProjectRunExecutionRoute", () => {
  it("matches only the request that executes one run", () => {
    const run = "/api/control-plane/runs/run-1";
    assertEquals(isProjectRunExecutionRoute("POST", `${run}/execute`), true);
    assertEquals(isProjectRunExecutionRoute("GET", `${run}/execute`), false);
    assertEquals(isProjectRunExecutionRoute("POST", `${run}/stream`), false);
    assertEquals(isProjectRunExecutionRoute("POST", `${run}/resume`), false);
    assertEquals(isProjectRunExecutionRoute("POST", `${run}/execute/more`), false);
    assertEquals(isProjectRunExecutionRoute("POST", "/execute"), false);
  });
});
