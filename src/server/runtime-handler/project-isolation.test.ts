import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { PROJECT_RENDER_STAGES_ENV } from "#veryfront/rendering/project-render-stage.ts";
import {
  __resetRenderTrialsForTests,
  __setRenderTrialSinkForTests,
  recordReadyPages,
  startRenderTrial,
} from "#veryfront/rendering/project-render-trial.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { ProjectIsolationManager } from "./project-isolation.ts";

describe("server/runtime-handler/project-isolation", () => {
  function createManager(
    overrides: Partial<{
      maxConcurrentPerProject: number;
      circuitBreakerThreshold: number;
      circuitResetTimeMs: number;
      failureWindowMs: number;
    }> = {},
  ): ProjectIsolationManager {
    return new ProjectIsolationManager({
      maxConcurrentPerProject: 3,
      circuitBreakerThreshold: 2,
      circuitResetTimeMs: 100,
      failureWindowMs: 5000,
      ...overrides,
    });
  }

  describe("checkRequest", () => {
    it("should allow requests when no project slug is provided", () => {
      const manager = createManager();
      const result = manager.checkRequest(undefined);
      assertEquals(result.allowed, true);
      manager.shutdown();
    });

    it("should allow requests for a new project", () => {
      const manager = createManager();
      const result = manager.checkRequest("my-project");
      assertEquals(result.allowed, true);
      manager.shutdown();
    });

    it("should reject when max concurrent is reached", () => {
      const manager = createManager({ maxConcurrentPerProject: 2 });
      manager.startRequest("proj");
      manager.startRequest("proj");

      const result = manager.checkRequest("proj");
      assertEquals(result.allowed, false);
      assertEquals(result.reason, "max_concurrent");
      manager.shutdown();
    });

    it("should allow after completing a request that freed a slot", () => {
      const manager = createManager({ maxConcurrentPerProject: 2 });
      manager.startRequest("proj");
      manager.startRequest("proj");
      manager.completeRequest("proj", false);

      const result = manager.checkRequest("proj");
      assertEquals(result.allowed, true);
      manager.shutdown();
    });

    it("should reject when circuit is open", () => {
      const manager = createManager({
        circuitBreakerThreshold: 2,
        circuitResetTimeMs: 60_000,
      });

      manager.startRequest("proj");
      manager.completeRequest("proj", true); // failure 1
      manager.startRequest("proj");
      manager.completeRequest("proj", true); // failure 2 - opens circuit

      const result = manager.checkRequest("proj");
      assertEquals(result.allowed, false);
      assertEquals(result.reason, "circuit_open");
      const waitTimeMs = result.waitTimeMs ?? 0;
      assert(waitTimeMs > 0, "an open circuit must return a positive retry hint");
      assert(
        waitTimeMs <= 60_000,
        "the retry hint cannot exceed the configured circuitResetTimeMs",
      );
      assert(waitTimeMs > 59_000, "a just-opened circuit must report nearly the full reset window");
      manager.shutdown();
    });

    it("should not affect different projects", () => {
      const manager = createManager({ maxConcurrentPerProject: 1 });
      manager.startRequest("proj-a");

      const checkA = manager.checkRequest("proj-a");
      assertEquals(checkA.allowed, false);

      const checkB = manager.checkRequest("proj-b");
      assertEquals(checkB.allowed, true);
      manager.shutdown();
    });
  });

  describe("startRequest", () => {
    it("should be a no-op for undefined slug", () => {
      const manager = createManager();
      manager.startRequest(undefined);
      assertEquals(Object.keys(manager.getStats()).length, 0);
      manager.shutdown();
    });

    it("should increment in-flight count", () => {
      const manager = createManager();
      manager.startRequest("proj");
      manager.startRequest("proj");

      const stats = manager.getStats();
      assertEquals(stats["proj"]?.inFlight, 2);
      assertEquals(stats["proj"]?.totalRequests, 2);
      manager.shutdown();
    });
  });

  describe("completeRequest", () => {
    it("should be a no-op for undefined slug", () => {
      const manager = createManager();
      manager.completeRequest(undefined, false);
      assertEquals(Object.keys(manager.getStats()).length, 0);
      manager.shutdown();
    });

    it("should be a no-op for unknown project slug", () => {
      const manager = createManager();
      manager.completeRequest("unknown", false);
      assertEquals(Object.keys(manager.getStats()).length, 0);
      manager.shutdown();
    });

    it("should decrement in-flight count", () => {
      const manager = createManager();
      manager.startRequest("proj");
      manager.startRequest("proj");
      manager.completeRequest("proj", false);
      assertEquals(manager.getStats()["proj"]?.inFlight, 1);
      manager.shutdown();
    });

    it("should not go below zero in-flight", () => {
      const manager = createManager();
      manager.startRequest("proj");
      manager.completeRequest("proj", false);
      manager.completeRequest("proj", false);
      assertEquals(manager.getStats()["proj"]?.inFlight, 0);
      manager.shutdown();
    });

    it("should record timeout failures", () => {
      const manager = createManager();
      manager.startRequest("proj");
      manager.completeRequest("proj", true);

      const stats = manager.getStats()["proj"];
      assertEquals(stats?.totalTimeouts, 1);
      assertEquals(stats?.recentFailures, 1);
      manager.shutdown();
    });

    it("should record a timeout without releasing in-flight work", () => {
      const manager = createManager();
      manager.startRequest("proj");
      manager.recordTimeout("proj");

      const stats = manager.getStats()["proj"];
      assertEquals(stats?.inFlight, 1);
      assertEquals(stats?.totalTimeouts, 1);
      assertEquals(stats?.recentFailures, 1);
      manager.shutdown();
    });

    it("tells an opened circuit whose project has pages that fail in its worker", async () => {
      const release = { projectId: "proj-id", releaseId: "release" };
      const path = "/pages/index.tsx";
      const entries: LogEntry[] = [];
      const unsubscribe = __subscribeLogRecordEmitter((entry) => entries.push(entry));
      __setRenderTrialSinkForTests(() => {});
      Deno.env.set(PROJECT_RENDER_STAGES_ENV, "proj-id:trial");
      Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      await __resetPoolForTests();
      const manager = createManager({ circuitBreakerThreshold: 1 });
      try {
        recordReadyPages(release, [path]);
        const page = {
          ...release,
          projectSlug: "tried",
          environment: "production",
          path,
          page: path,
          startedAt: performance.now(),
        };
        await startRenderTrial(page)?.run(() => Promise.reject(new Error("failed")));
        for (const slug of ["tried", "other"]) {
          manager.startRequest(slug);
          manager.completeRequest(slug, true);
        }
        assertEquals(
          entries.filter(({ message }) => message.includes("render trial"))
            .map(({ project_slug, context }) => [project_slug, context]),
          [["tried", { phase: "waiting" }]],
        );
      } finally {
        manager.shutdown();
        unsubscribe();
        Deno.env.delete(PROJECT_RENDER_STAGES_ENV);
        Deno.env.delete("WORKER_ISOLATION_PROCESS");
        Deno.env.delete("WORKER_ISOLATION_ENABLED");
        await __resetPoolForTests();
        __setRenderTrialSinkForTests(undefined);
        __resetRenderTrialsForTests();
      }
    });

    it("should open circuit after reaching failure threshold", () => {
      const manager = createManager({ circuitBreakerThreshold: 2 });
      manager.startRequest("proj");
      manager.completeRequest("proj", true);
      assertEquals(manager.getStats()["proj"]?.circuitOpen, false);

      manager.startRequest("proj");
      manager.completeRequest("proj", true);
      assertEquals(manager.getStats()["proj"]?.circuitOpen, true);
      manager.shutdown();
    });

    it("should not count failures older than the failure window", () => {
      using time = new FakeTime();
      const manager = createManager({ circuitBreakerThreshold: 2, failureWindowMs: 5_000 });

      manager.startRequest("proj");
      manager.completeRequest("proj", true);
      // Below the 60s cleanup interval, so only recordTimeout's own filter can prune.
      time.tick(6_000);
      manager.startRequest("proj");
      manager.completeRequest("proj", true);

      assertEquals(
        manager.getStats()["proj"]?.recentFailures,
        1,
        "a failure older than failureWindowMs must not count toward the breaker",
      );
      assertEquals(
        manager.getStats()["proj"]?.circuitOpen,
        false,
        "two failures separated by more than the window must not open the circuit",
      );
      manager.shutdown();
    });
  });

  describe("getStats", () => {
    it("should return empty stats when no projects tracked", () => {
      const manager = createManager();
      assertEquals(manager.getStats(), {});
      manager.shutdown();
    });

    it("should return stats for tracked projects", () => {
      const manager = createManager();
      manager.startRequest("proj-a");
      manager.startRequest("proj-b");

      const stats = manager.getStats();
      assertEquals(Object.keys(stats).length, 2);
      assertEquals(stats["proj-a"]?.inFlight, 1);
      assertEquals(stats["proj-b"]?.inFlight, 1);
      manager.shutdown();
    });
  });

  describe("shutdown", () => {
    it("should clear all tracked projects", () => {
      const manager = createManager();
      manager.startRequest("proj-a");
      manager.startRequest("proj-b");
      manager.shutdown();
      assertEquals(manager.getStats(), {});
    });
  });

  describe("circuit breaker reset", () => {
    it("should reset circuit at the exact reset time boundary", () => {
      using time = new FakeTime();
      const manager = createManager({
        circuitBreakerThreshold: 1,
        circuitResetTimeMs: 50,
      });

      try {
        manager.startRequest("proj");
        manager.completeRequest("proj", true); // opens circuit

        const beforeReset = manager.checkRequest("proj");
        assertEquals(beforeReset.allowed, false);
        assertEquals(beforeReset.reason, "circuit_open");
        assertEquals(beforeReset.waitTimeMs, 50);

        time.tick(49);
        const justBeforeReset = manager.checkRequest("proj");
        assertEquals(justBeforeReset.allowed, false);
        assertEquals(justBeforeReset.reason, "circuit_open");
        assertEquals(justBeforeReset.waitTimeMs, 1);

        time.tick(1);
        const afterReset = manager.checkRequest("proj");
        assertEquals(afterReset.allowed, true);
      } finally {
        manager.shutdown();
      }
    });
  });
});
