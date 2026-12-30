import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { exportSPKI, generateKeyPair, SignJWT } from "npm:jose@5.9.6";
import { createAuthProvider } from "../../extensions/ext-auth-jwt/src/index.ts";
import { resolveRenderGenerationIdentity } from "./render-generation-binding.ts";
import {
  renderPreparedGenerationWithGrant,
  renderWithGenerationGrant,
  verifyRenderGenerationGrant,
} from "./render-generation-grant.ts";
import { RenderGenerationPool } from "./render-generation-pool.ts";
import { RenderGeneration } from "./render-generation.ts";
import { withTimeoutThrow } from "./utils/stream-utils.ts";

const binding = Object.freeze({
  projectId: "00000000-0000-4000-8000-000000000001",
  environmentId: "00000000-0000-4000-8000-000000000002",
  sourceSnapshotId: "source-1",
  configurationId: "config-1",
  dependencySnapshotId: "dependencies-1",
  artifactId: "artifact-1",
  frameworkId: "framework-1",
  runtimeId: "runtime-1",
  executionPolicyId: "policy-1",
});

describe("renderer generation grant consumption", () => {
  it("accepts the API grant contract for the captured framework binding", async () => {
    const fixture = await setup();
    assertEquals(await fixture.verify(await fixture.sign()), fixture.identity);
  });

  it("refuses every changed immutable input", async () => {
    const fixture = await setup();
    const token = await fixture.sign();
    for (const field of Object.keys(binding) as (keyof typeof binding)[]) {
      await assertRejects(() =>
        fixture.verify(token, { ...binding, [field]: binding[field] + "-other" })
      );
    }
  });

  it("refuses missing, broader and wrong-purpose claims even with a valid signature", async () => {
    const fixture = await setup();
    for (
      const claims of [
        { tokenUse: "project_scoped_service_account" },
        { aud: "veryfront-api" },
        { aud: ["veryfront-renderer"] },
        { scope: ["read"] },
        { userId: "synthetic-user" },
        { sub: "synthetic-user" },
        { iat: undefined },
        { exp: undefined },
        { exp: fixture.now - 1 },
        { iat: fixture.now + 60 },
        { exp: fixture.now + 301 },
        { exp: fixture.now },
      ]
    ) await assertRejects(() => fixture.sign(claims).then((token) => fixture.verify(token)));
    for (const typ of [null, "JWT", "vf-run+jwt"]) {
      await assertRejects(() => fixture.sign({}, typ).then((token) => fixture.verify(token)));
    }
  });

  it("refuses another signing key and malformed tokens with a content-free error", async () => {
    const fixture = await setup();
    const other = await setup();
    for (const token of [await other.sign(), "not-a-token", "", "x".repeat(16_385)]) {
      await assertRejects(() => fixture.verify(token), Error, "Invalid render generation grant");
    }
  });

  it("rejects a different publication before executor startup and frees the pool slot", async () => {
    const { input, events } = await preparedFixture();
    try {
      await assertRejects(() => renderPreparedGenerationWithGrant({ ...input, token: "invalid" }));
      assertEquals(events, []);
      const attempt = renderPreparedGenerationWithGrant(input);
      input.binding.artifactId = "other-graph";
      await assertRejects(() => attempt, Error, "artifact");
      assertEquals(events, ["prepare", "release"]);

      input.binding.artifactId = binding.artifactId;
      const responses = await Promise.all([
        renderPreparedGenerationWithGrant(input),
        renderPreparedGenerationWithGrant(input),
      ]);
      for (const response of responses) assertEquals(await response.text(), "rendered");
      await assertRejects(() => renderPreparedGenerationWithGrant({ ...input, token: "invalid" }));
    } finally {
      await input.pool.close();
    }
    assertEquals(events, [
      "prepare",
      "release",
      "prepare",
      "start",
      "render",
      "render",
      "stop",
      "release",
    ]);
  });

  for (const phase of ["publication", "readiness"]) {
    it(`rejects expiry during shared ${phase} without retiring the owner`, async () => {
      const { input, events, fixture } = await preparedFixture(1);
      const longer = await fixture.sign({ exp: fixture.now + 120 });
      using time = new FakeTime(fixture.now * 1000);
      const dispatch = {
        ...input.dispatch,
        createArtifacts() {
          const owner = input.dispatch.createArtifacts();
          return {
            ...owner,
            async prepare() {
              const publication = await owner.prepare();
              if (phase === "publication") time.tick(60_000);
              return publication;
            },
          };
        },
        createExecutor: () => ({
          ...input.dispatch.createExecutor(),
          async start() {
            events.push("launch");
            if (phase === "readiness") time.tick(60_000);
          },
        }),
      };
      try {
        await assertRejects(
          () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
          Error,
          "Invalid render generation grant",
        );
        assertEquals(
          events,
          phase === "publication" ? ["prepare", "start"] : ["prepare", "start", "launch"],
        );
        const response = await renderPreparedGenerationWithGrant({ ...input, token: longer });
        assertEquals(await response.text(), "rendered");
      } finally {
        await input.pool.close();
      }
      assertEquals(events, ["prepare", "start", "launch", "render", "stop", "release"]);
    });

    it(`releases an expired request while shared ${phase} is still blocked`, async () => {
      const { input, events, fixture } = await preparedFixture(1);
      const longer = await fixture.sign({ exp: fixture.now + 120 });
      using time = new FakeTime(fixture.now * 1000);
      const waiting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pause = async (step: string) => {
        if (phase !== step) return;
        waiting.resolve();
        await resume.promise;
      };
      const dispatch = {
        ...input.dispatch,
        createArtifacts() {
          const owner = input.dispatch.createArtifacts();
          return {
            ...owner,
            async prepare() {
              await pause("publication");
              return await owner.prepare();
            },
          };
        },
        createExecutor: () => ({
          ...input.dispatch.createExecutor(),
          start: () => pause("readiness"),
        }),
      };
      try {
        const expiring = renderPreparedGenerationWithGrant({ ...input, dispatch });
        const outcome = expiring.then(() => "rendered", (error: Error) => error.message);
        await waiting.promise;
        await time.tickAsync(60_000);
        await time.runMicrotasks();
        assertEquals(
          await Promise.race([outcome, Promise.resolve("still pending")]),
          "Invalid render generation grant",
        );
        // The only pool slot is free while the shared startup keeps running.
        const pending = renderPreparedGenerationWithGrant({ ...input, dispatch, token: longer });
        resume.resolve();
        assertEquals(await (await pending).text(), "rendered");
      } finally {
        resume.resolve();
        await input.pool.close();
      }
      assertEquals(events, ["prepare", "start", "render", "stop", "release"]);
    });

    it(`frees a cancelled request slot during shared ${phase}`, async () => {
      const { input, events } = await preparedFixture(1);
      const waiting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pause = async (step: string) => {
        if (phase !== step) return;
        waiting.resolve();
        await resume.promise;
      };
      const dispatch = {
        ...input.dispatch,
        createArtifacts() {
          const owner = input.dispatch.createArtifacts();
          return {
            ...owner,
            async prepare() {
              await pause("publication");
              return await owner.prepare();
            },
          };
        },
        createExecutor: () => ({
          ...input.dispatch.createExecutor(),
          start: () => pause("readiness"),
        }),
      };
      try {
        await disconnectDuringStartup({ ...input, dispatch }, waiting.promise);
        resume.resolve();
        const response = await renderPreparedGenerationWithGrant({ ...input, dispatch });
        assertEquals(await response.text(), "rendered");
      } finally {
        resume.resolve();
        await input.pool.close();
      }
      assertEquals(events, ["prepare", "start", "render", "stop", "release"]);
    });
  }

  it("retains a failed launch when the last waiter left and stop fails", async () => {
    const { input, events } = await preparedFixture();
    const launching = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    let confirmed = false;
    const dispatch = {
      ...input.dispatch,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        start() {
          launching.resolve();
          return ready.promise;
        },
        async stop() {
          stopping.resolve();
          if (!confirmed) throw new Error("unconfirmed stop");
        },
      }),
    };
    try {
      await disconnectDuringStartup({ ...input, dispatch }, launching.promise);
      ready.reject(new Error("failed after disconnect"));
      await withTimeoutThrow(stopping.promise, 1000, "stop after disconnect");
      await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
      assertEquals(events, ["prepare", "start"]);
    } finally {
      confirmed = true;
      ready.resolve();
      await input.pool.close();
    }
    assertEquals(events, ["prepare", "start", "release"]);
  });

  it("retires a stalled publication and retains capacity until the write settles", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const writing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const owner = input.dispatch.createArtifacts();
    const dispatch = {
      ...input.dispatch,
      publicationTimeoutMs: 1000,
      createArtifacts: () => ({
        async prepare() {
          const publication = await owner.prepare();
          writing.resolve();
          await finish.promise;
          return publication;
        },
        async release() {
          events.push("releasing");
          await finish.promise;
          await owner.release();
        },
      }),
    };
    try {
      const pending = renderPreparedGenerationWithGrant({ ...input, dispatch });
      const outcome = pending.then(() => "rendered", (error: Error) => error.message);
      await writing.promise;
      await time.tickAsync(999);
      assertEquals(events, ["prepare"]);
      await time.tickAsync(1);
      await time.runMicrotasks();
      assertEquals(events, ["prepare", "releasing"]);
      await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
      finish.resolve();
      assertEquals(await outcome, "Render artifact publication timed out after 1000ms");
      assertEquals(events, ["prepare", "releasing", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
    } finally {
      finish.resolve();
      await input.pool.close();
    }
  });

  it("retires publication after the last waiter leaves and ignores a late failure", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const writing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<never>();
    const dispatch = {
      ...input.dispatch,
      publicationTimeoutMs: 1000,
      createArtifacts: () => ({
        ...input.dispatch.createArtifacts(),
        prepare() {
          writing.resolve();
          return finish.promise;
        },
        async release() {
          finish.reject(new Error("publication cancelled"));
          await finish.promise.catch(() => {});
          events.push("release");
        },
      }),
    };
    try {
      await disconnectDuringStartup({ ...input, dispatch }, writing.promise);
      assertEquals(events, []);
      await time.tickAsync(1000);
      await time.runMicrotasks();
      assertEquals(events, ["release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
    } finally {
      await input.pool.close();
    }
  });

  it("rejects invalid startup deadlines before creating an artifact owner", async () => {
    const { input, events } = await preparedFixture();
    try {
      for (const timeoutMs of [0, -1, 0.5, NaN, Infinity, 2 ** 31]) {
        for (const phase of ["publication", "launch"]) {
          const dispatch = { ...input.dispatch, [`${phase}TimeoutMs`]: timeoutMs };
          await assertRejects(
            () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
            RangeError,
            `${phase} timeout`,
          );
        }
      }
      assertEquals(events, []);
    } finally {
      await input.pool.close();
    }
  });

  it("retires a hung launch after grant expiry but retains artifacts on failed stop", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    const longer = await fixture.sign({ exp: fixture.now + 120 });
    using time = new FakeTime(fixture.now * 1000);
    const launching = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let confirmed = false;
    const dispatch = {
      ...input.dispatch,
      launchTimeoutMs: 90_000,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        start() {
          launching.resolve();
          return ready.promise;
        },
        async stop() {
          events.push("stop");
          if (!confirmed) throw new Error("unconfirmed stop");
        },
      }),
    };
    try {
      const expired = assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
        Error,
        "Invalid render generation grant",
      );
      await launching.promise;
      await time.tickAsync(60_000);
      await expired;
      assertEquals(events, ["prepare", "start"]);
      await time.tickAsync(30_000);
      await time.runMicrotasks();
      assertEquals(events, ["prepare", "start", "stop"]);
      await assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, token: longer }),
        Error,
        "draining",
      );
    } finally {
      confirmed = true;
      await input.pool.close();
      ready.resolve();
    }
    assertEquals(events, ["prepare", "start", "stop", "stop", "release"]);
  });

  for (const reason of ["abort", "expiry"]) {
    it(`detaches on ${reason} while a timed-out launch is stopping`, async () => {
      const { input, events, fixture } = await preparedFixture(1);
      const longer = await fixture.sign({ exp: fixture.now + 120 });
      using time = new FakeTime(fixture.now * 1000);
      const abort = new AbortController();
      const request = new Request(input.request, { signal: abort.signal });
      const launching = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      const dispatch = {
        ...input.dispatch,
        launchTimeoutMs: 1000,
        createExecutor: () => ({
          ...input.dispatch.createExecutor(),
          start() {
            launching.resolve();
            return ready.promise;
          },
          stop() {
            events.push("stop");
            return stopped.promise;
          },
        }),
      };
      try {
        const pending = renderPreparedGenerationWithGrant({ ...input, request, dispatch });
        const outcome = pending.then(() => "rendered", (error: Error) => error.message);
        await launching.promise;
        await time.tickAsync(1000);
        await time.runMicrotasks();
        assertEquals(events, ["prepare", "start", "stop"]);
        if (reason === "abort") abort.abort(new Error("disconnected"));
        else await time.tickAsync(59_000);
        await time.runMicrotasks();
        assertEquals(
          await Promise.race([outcome, Promise.resolve("still pending")]),
          reason === "abort" ? "disconnected" : "Invalid render generation grant",
        );
        await assertRejects(
          () => renderPreparedGenerationWithGrant({ ...input, token: longer }),
          Error,
          "draining",
        );
        assertEquals(events, ["prepare", "start", "stop"]);
      } finally {
        stopped.resolve();
        ready.resolve();
        await input.pool.close();
      }
      assertEquals(events, ["prepare", "start", "stop", "release"]);
    });
  }

  it("retries a failed stop on exit without retiring a replacement", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const launching = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let reportExit!: () => Promise<void>;
    let confirmed = false;
    const dispatch = {
      ...input.dispatch,
      launchTimeoutMs: 1000,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        start(onExit: () => Promise<void>) {
          reportExit = onExit;
          launching.resolve();
          return ready.promise;
        },
        async stop() {
          events.push("stop");
          if (!confirmed) throw new Error("unconfirmed stop");
        },
      }),
    };
    try {
      await disconnectDuringStartup({ ...input, dispatch }, launching.promise);
      await time.tickAsync(1000);
      await time.runMicrotasks();
      assertEquals(events, ["prepare", "start", "stop"]);
      await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
      confirmed = true;
      await Promise.all([reportExit(), reportExit()]);
      assertEquals(events, ["prepare", "start", "stop", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
      await reportExit();
      assertEquals(events.slice(5), ["prepare", "start", "render"]);
    } finally {
      confirmed = true;
      ready.resolve();
      await input.pool.close();
    }
  });

  for (const retrySucceeds of [true, false]) {
    it(`bounds exit-during-stop cleanup when retry succeeds: ${retrySucceeds}`, async () => {
      const { input, events, fixture } = await preparedFixture(1);
      using time = new FakeTime(fixture.now * 1000);
      const launching = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const stopping = Promise.withResolvers<void>();
      const firstStop = Promise.withResolvers<void>();
      let reportExit!: () => Promise<void>;
      let stops = 0;
      let confirmed = false;
      const dispatch = {
        ...input.dispatch,
        launchTimeoutMs: 1000,
        createExecutor: () => ({
          ...input.dispatch.createExecutor(),
          start(onExit: () => Promise<void>) {
            reportExit = onExit;
            launching.resolve();
            return ready.promise;
          },
          async stop() {
            events.push("stop");
            stops++;
            if (stops === 1) {
              stopping.resolve();
              await firstStop.promise;
            }
            if (!confirmed) throw new Error("unconfirmed stop");
          },
        }),
      };
      try {
        await disconnectDuringStartup({ ...input, dispatch }, launching.promise);
        await time.tickAsync(1000);
        await stopping.promise;
        const exit = reportExit();
        const duplicate = reportExit();
        const outcome = Promise.all([exit, duplicate]).then(() => "retired", () => "failed");
        await time.runMicrotasks();
        assertEquals(stops, 1);
        assertEquals(events, ["prepare", "start", "stop"]);
        await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
        confirmed = retrySucceeds;
        firstStop.reject(new Error("unconfirmed stop"));
        await time.runMicrotasks();
        assertEquals(await outcome, retrySucceeds ? "retired" : "failed");
        assertEquals(stops, 2);
        if (!retrySucceeds) {
          assertEquals(events, ["prepare", "start", "stop", "stop"]);
          await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
          confirmed = true;
          await reportExit();
          assertEquals(stops, 3);
        }
        assertEquals(events, ["prepare", "start", ...Array(stops).fill("stop"), "release"]);
        const retiredEvents = events.length;
        const replacement = await renderPreparedGenerationWithGrant(input);
        assertEquals(await replacement.text(), "rendered");
        await reportExit();
        assertEquals(events.slice(retiredEvents), ["prepare", "start", "render"]);
      } finally {
        confirmed = true;
        firstStop.resolve();
        ready.resolve();
        await input.pool.close();
      }
    });
  }

  it("retries when exit follows stop rejection before pool retirement settles", async () => {
    const { input, events } = await preparedFixture(1);
    const identity = await resolveRenderGenerationIdentity(input.binding);
    const stopping = Promise.withResolvers<void>();
    const firstStop = Promise.withResolvers<void>();
    let reportExit!: () => Promise<void>;
    let stops = 0;
    const dispatch = {
      ...input.dispatch,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async start(onExit: () => Promise<void>) {
          reportExit = onExit;
        },
        stop() {
          events.push("stop");
          stopping.resolve();
          return ++stops === 1 ? firstStop.promise : Promise.resolve();
        },
      }),
    };
    try {
      const response = await renderPreparedGenerationWithGrant({ ...input, dispatch });
      await response.text();
      const retirement = assertRejects(() => input.pool.retire(identity), Error, "unconfirmed");
      await stopping.promise;
      // The owner is already awaiting firstStop. Report exit from the next
      // rejection handler while the failure is still propagating to the pool.
      const exit = firstStop.promise.catch(reportExit);
      firstStop.reject(new Error("unconfirmed stop"));
      await Promise.all([retirement, exit]);
      assertEquals(events, ["prepare", "start", "render", "stop", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
    } finally {
      firstStop.resolve();
      await input.pool.close();
    }
  });

  it("preserves the launch failure when retirement also fails", async () => {
    const { input, events } = await preparedFixture(1);
    const launchError = new Error("failed launch");
    const stopError = new Error("unconfirmed stop");
    let confirmed = false;
    const dispatch = {
      ...input.dispatch,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async start() {
          throw launchError;
        },
        async stop() {
          if (!confirmed) throw stopError;
        },
      }),
    };
    try {
      const error = await assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
      );
      if (!(error instanceof AggregateError)) throw new Error("Expected both failures");
      assertEquals(error.cause, launchError);
      assertEquals(error.errors, [launchError, stopError]);
      assertEquals(events, ["prepare", "start"]);
    } finally {
      confirmed = true;
      await input.pool.close();
    }
  });

  it("rejects publication at its deadline before constructing an executor", async () => {
    const { input, events } = await preparedFixture();
    let now = 0;
    const original = Object.getOwnPropertyDescriptor(performance, "now");
    const owner = input.dispatch.createArtifacts();
    const dispatch = {
      ...input.dispatch,
      publicationTimeoutMs: 1000,
      createArtifacts: () => ({
        ...owner,
        prepare() {
          now += 1000;
          return owner.prepare();
        },
      }),
    };
    try {
      Object.defineProperty(performance, "now", { configurable: true, value: () => now });
      await assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
        Error,
        "Render artifact publication timed out",
      );
      assertEquals(events, ["prepare", "release"]);
    } finally {
      if (original) Object.defineProperty(performance, "now", original);
      else Reflect.deleteProperty(performance, "now");
      await input.pool.close();
    }
  });

  it("rejects readiness at the launch deadline even before the timer runs", async () => {
    const { input, events } = await preparedFixture();
    let now = 0;
    const original = Object.getOwnPropertyDescriptor(performance, "now");
    const dispatch = {
      ...input.dispatch,
      launchTimeoutMs: 1000,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async start() {
          now += 1000;
        },
      }),
    };
    try {
      Object.defineProperty(performance, "now", { configurable: true, value: () => now });
      await assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
        Error,
        "Prepared executor launch timed out",
      );
      assertEquals(events, ["prepare", "start", "stop", "release"]);
    } finally {
      if (original) Object.defineProperty(performance, "now", original);
      else Reflect.deleteProperty(performance, "now");
      await input.pool.close();
    }
  });

  it("retires a stalled launch and admits a replacement before late readiness", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const launching = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const dispatch = {
      ...input.dispatch,
      launchTimeoutMs: 1000,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        start() {
          launching.resolve();
          return ready.promise;
        },
      }),
    };
    try {
      const pending = renderPreparedGenerationWithGrant({ ...input, dispatch });
      const outcome = pending.then(() => "rendered", (error: Error) => error.message);
      await launching.promise;
      await time.tickAsync(999);
      assertEquals(events, ["prepare", "start"]);
      await time.tickAsync(1);
      await time.runMicrotasks();
      assertEquals(
        await Promise.race([outcome, Promise.resolve("still pending")]),
        "Prepared executor launch timed out after 1000ms",
      );
      assertEquals(events, ["prepare", "start", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
      ready.resolve();
      await time.runMicrotasks();
      assertEquals(events.slice(4), ["prepare", "start", "render"]);
    } finally {
      ready.resolve();
      await input.pool.close();
    }
  });

  it("retires a failed launch before admitting a fresh executor for the same grant", async () => {
    const { input, events } = await preparedFixture();
    const dispatch = {
      ...input.dispatch,
      createExecutor() {
        const executor = input.dispatch.createExecutor();
        let launch: Promise<void> | undefined;
        const start = () => launch ??= Promise.reject(new Error("exit before readiness"));
        return {
          ...executor,
          start,
          async render() {
            await start();
            return await executor.render();
          },
        };
      },
    };
    try {
      await assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
        Error,
        "exit before readiness",
      );
      assertEquals(events, ["prepare", "start", "stop", "release"]);
      const response = await renderPreparedGenerationWithGrant(input);
      assertEquals(await response.text(), "rendered");
    } finally {
      await input.pool.close();
    }
  });

  it("interrupts pending startup without letting a late failure retire its replacement", async () => {
    const { input, events } = await preparedFixture();
    const identity = await resolveRenderGenerationIdentity(input.binding);
    let reportExit!: () => Promise<void>;
    const launching = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const dispatch = {
      ...input.dispatch,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        start(onExit: () => Promise<void>) {
          reportExit = onExit;
          launching.resolve();
          return ready.promise;
        },
      }),
    };
    try {
      const interrupted = assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
        Error,
        "interrupted launch",
      );
      await launching.promise;
      await input.pool.retire(identity);
      await interrupted;
      assertEquals(events, ["prepare", "start", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
      ready.reject(new Error("late launch failure"));
      await reportExit();
      const next = await renderPreparedGenerationWithGrant(input);
      assertEquals(await next.text(), "rendered");
      assertEquals(events.slice(4), ["prepare", "start", "render", "render"]);
    } finally {
      ready.resolve();
      await input.pool.close();
    }
  });

  it("stops a process that exits before readiness without waiting out the drain", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const launching = Promise.withResolvers<() => Promise<void>>();
    const ready = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const dispatch = {
      ...input.dispatch,
      drainTimeoutMs: 10_000,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        start(onExit: () => Promise<void>) {
          launching.resolve(onExit);
          return ready.promise;
        },
        stop() {
          events.push("stop");
          return stopped.promise;
        },
      }),
    };
    try {
      const pending = renderPreparedGenerationWithGrant({ ...input, dispatch });
      const outcome = pending.then(() => "rendered", (error: Error) => error.message);
      const reportExit = await launching.promise;
      const retirement = reportExit();
      await time.runMicrotasks();
      assertEquals(events, ["prepare", "start", "stop"]);
      await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
      stopped.resolve();
      await retirement;
      assertEquals(await outcome, "Prepared executor exited before readiness");
      assertEquals(events, ["prepare", "start", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
      ready.reject(new Error("late launch failure"));
      await time.runMicrotasks();
      const next = await renderPreparedGenerationWithGrant(input);
      assertEquals(await next.text(), "rendered");
      assertEquals(events.slice(4), ["prepare", "start", "render", "render"]);
    } finally {
      stopped.resolve();
      ready.resolve();
      await input.pool.close();
    }
  });

  it("interrupts pending headers on executor exit and cancels a late body", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const rendering = Promise.withResolvers<void>();
    const headers = Promise.withResolvers<Response>();
    const stopped = Promise.withResolvers<void>();
    let reportExit!: () => Promise<void>;
    const dispatch = {
      ...input.dispatch,
      drainTimeoutMs: 10_000,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async start(onExit: () => Promise<void>) {
          reportExit = onExit;
        },
        render() {
          rendering.resolve();
          return headers.promise;
        },
        stop() {
          events.push("stop");
          return stopped.promise;
        },
      }),
    };
    try {
      const pending = renderPreparedGenerationWithGrant({ ...input, dispatch });
      const outcome = pending.then(() => "rendered", (error: Error) => error.message);
      await rendering.promise;
      const retirement = reportExit();
      await time.runMicrotasks();
      assertEquals(events, ["prepare", "start", "stop"]);
      assertEquals(await outcome, "Prepared executor exited before response headers");
      await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
      stopped.resolve();
      await retirement;
      assertEquals(events, ["prepare", "start", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      let cancelled = false;
      headers.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        ),
      );
      await time.runMicrotasks();
      assertEquals(cancelled, true);
      assertEquals(await replacement.text(), "rendered");
    } finally {
      headers.resolve(new Response(null));
      stopped.resolve();
      await input.pool.close();
    }
  });

  it("detaches a disconnected caller but counts pending headers until a late body cancels", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const client = new AbortController();
    const rendering = Promise.withResolvers<void>();
    const headers = Promise.withResolvers<Response>();
    const cancelled = Promise.withResolvers<void>();
    const dispatch = {
      ...input.dispatch,
      createExecutor() {
        const executor = input.dispatch.createExecutor();
        return {
          ...executor,
          render() {
            if (client.signal.aborted) return executor.render();
            rendering.resolve();
            return headers.promise;
          },
        };
      },
    };
    try {
      const request = new Request(input.request, { signal: client.signal });
      const pending = renderPreparedGenerationWithGrant({ ...input, request, dispatch });
      const reason = new Error("disconnected before headers");
      let outcome: unknown;
      void pending.then((response) => outcome = response, (error) => outcome = error);
      await rendering.promise;
      client.abort(reason);
      await time.runMicrotasks();
      assertEquals(outcome, reason);
      const retry = () => renderPreparedGenerationWithGrant({ ...input, dispatch });
      await assertRejects(retry, Error, "request capacity");
      headers.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              events.push("cancel");
              return cancelled.promise;
            },
          }),
        ),
      );
      await time.runMicrotasks();
      assertEquals(events, ["prepare", "start", "cancel"]);
      await assertRejects(retry, Error, "request capacity");
      cancelled.resolve();
      await time.runMicrotasks();
      assertEquals(await (await retry()).text(), "rendered");
    } finally {
      headers.resolve(new Response(null));
      cancelled.resolve();
      await input.pool.close();
    }
    assertEquals(events, ["prepare", "start", "cancel", "render", "stop", "release"]);
  });

  it("keeps client cancellation distinct from executor exit during a response", async () => {
    const { input, events } = await preparedFixture(1);
    const client = new AbortController();
    const dispatch = {
      ...input.dispatch,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async render() {
          return new Response(
            new ReadableStream({
              cancel() {
                events.push("cancel");
              },
            }),
          );
        },
      }),
    };
    try {
      const request = new Request(input.request, { signal: client.signal });
      const response = await renderPreparedGenerationWithGrant({ ...input, request, dispatch });
      client.abort();
      assertEquals(await response.text(), "");
      assertEquals(events, ["prepare", "start", "cancel"]);
    } finally {
      await input.pool.close();
    }
  });

  it("errors a partial response on executor exit during graceful retirement", async () => {
    const { input, events, fixture } = await preparedFixture(1);
    using time = new FakeTime(fixture.now * 1000);
    const stopped = Promise.withResolvers<void>();
    let reportExit!: () => Promise<void>;
    const dispatch = {
      ...input.dispatch,
      drainTimeoutMs: 10_000,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async start(onExit: () => Promise<void>) {
          reportExit = onExit;
        },
        async render() {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
              },
              cancel() {
                events.push("cancel");
              },
            }),
          );
        },
        stop() {
          events.push("stop");
          return stopped.promise;
        },
      }),
    };
    const response = await renderPreparedGenerationWithGrant({ ...input, dispatch });
    const reader = response.body!.getReader();
    try {
      const retirement = input.pool.retire(fixture.identity);
      assertEquals((await reader.read()).value, new Uint8Array([1]));
      let outcome = "pending";
      const read = reader.read().then(
        () => outcome = "resolved",
        (error: Error) => outcome = error.message,
      );
      await time.runMicrotasks();
      assertEquals(outcome, "pending");
      const exit = reportExit();
      await time.runMicrotasks();
      assertEquals(outcome, "Prepared executor exited during response body");
      assertEquals(events, ["prepare", "start", "cancel", "stop"]);
      await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
      stopped.resolve();
      await Promise.all([read, retirement, exit]);
      assertEquals(events, ["prepare", "start", "cancel", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
    } finally {
      stopped.resolve();
      await reader.cancel().catch(() => {});
      await input.pool.close();
    }
  });

  for (const timing of ["before drain", "during drain"]) {
    it(`stops on exit ${timing} even when source cancellation stalls`, async () => {
      const { input, events, fixture } = await preparedFixture(1);
      using time = new FakeTime(fixture.now * 1000);
      const cancelled = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      let reportExit!: () => Promise<void>;
      const dispatch = {
        ...input.dispatch,
        drainTimeoutMs: 10_000,
        createExecutor: () => ({
          ...input.dispatch.createExecutor(),
          async start(onExit: () => Promise<void>) {
            reportExit = onExit;
          },
          async render() {
            return new Response(
              new ReadableStream({
                cancel() {
                  events.push("cancel");
                  return cancelled.promise;
                },
              }),
            );
          },
          stop() {
            events.push("stop");
            return stopped.promise;
          },
        }),
      };
      const response = await renderPreparedGenerationWithGrant({ ...input, dispatch });
      const cancelling = response.body!.cancel();
      try {
        const retirement = timing === "during drain"
          ? input.pool.retire(fixture.identity)
          : undefined;
        await time.runMicrotasks();
        assertEquals(events, ["prepare", "start", "cancel"]);
        const exit = reportExit();
        await time.runMicrotasks();
        assertEquals(events, ["prepare", "start", "cancel", "stop"]);
        await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "capacity");
        stopped.resolve();
        await Promise.all([exit, retirement]);
        assertEquals(events, ["prepare", "start", "cancel", "stop", "release"]);
        const replacement = await renderPreparedGenerationWithGrant(input);
        cancelled.resolve();
        await cancelling;
        await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "capacity");
        assertEquals(await replacement.text(), "rendered");
      } finally {
        cancelled.resolve();
        stopped.resolve();
        await cancelling;
        await input.pool.close();
      }
    });
  }

  it("interrupts pending headers and body on confirmed stop before the exit report", async () => {
    const { input, events, fixture } = await preparedFixture();
    using time = new FakeTime(fixture.now * 1000);
    const headers = Promise.withResolvers<Response>();
    const rendering = Promise.withResolvers<void>();
    let reportExit!: () => Promise<void>;
    let stops = 0;
    const dispatch = {
      ...input.dispatch,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async start(onExit: () => Promise<void>) {
          reportExit = onExit;
        },
        async render(request: Request) {
          if (request.url.endsWith("/pending")) {
            rendering.resolve();
            return await headers.promise;
          }
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
              },
              cancel() {
                events.push("cancel");
              },
            }),
          );
        },
        async stop() {
          if (++stops === 1) throw new Error("Unconfirmed stop");
          events.push("stop");
        },
      }),
    };
    const response = await renderPreparedGenerationWithGrant({ ...input, dispatch });
    const reader = response.body!.getReader();
    try {
      assertEquals((await reader.read()).value, new Uint8Array([1]));
      const request = new Request("https://example.test/pending");
      const outcomes: string[] = [];
      const pending = renderPreparedGenerationWithGrant({ ...input, dispatch, request });
      const settled = Promise.all([pending, reader.read()].map((promise, index) =>
        promise.then(
          () => outcomes[index] = "resolved",
          (error: Error) => outcomes[index] = error.message,
        )
      ));
      await rendering.promise;
      await assertRejects(() => input.pool.retire(fixture.identity), Error, "Unconfirmed stop");
      assertEquals(events, ["prepare", "start"]);
      assertEquals(outcomes, []);
      await input.pool.retire(fixture.identity);
      await time.runMicrotasks();
      assertEquals(outcomes, [
        "Prepared executor exited before response headers",
        "Prepared executor exited during response body",
      ]);
      await settled;
      assertEquals(events, ["prepare", "start", "stop", "cancel", "release"]);
      headers.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              events.push("discard");
            },
          }),
        ),
      );
      await time.runMicrotasks();
      assertEquals(events.at(-1), "discard");
      const replacement = await renderPreparedGenerationWithGrant(input);
      await reportExit();
      assertEquals(await replacement.text(), "rendered");
    } finally {
      headers.resolve(new Response(null));
      await reader.cancel().catch(() => {});
      await input.pool.close();
    }
  });

  it("replaces a ready executor on exit and ignores its late exit reports", async () => {
    const { input, events } = await preparedFixture();
    let reportExit!: () => Promise<void>;
    let exited = false;
    const dispatch = {
      ...input.dispatch,
      createExecutor() {
        const executor = input.dispatch.createExecutor();
        return {
          ...executor,
          async start(onExit: () => Promise<void>) {
            reportExit = onExit;
          },
          async render() {
            if (exited) throw new Error("dispatch to exited process");
            return await executor.render();
          },
        };
      },
    };
    try {
      const first = await renderPreparedGenerationWithGrant({ ...input, dispatch });
      assertEquals(await first.text(), "rendered");
      exited = true;
      await reportExit();
      assertEquals(events, ["prepare", "start", "render", "stop", "release"]);
      const replacement = await renderPreparedGenerationWithGrant(input);
      assertEquals(await replacement.text(), "rendered");
      await reportExit();
      const next = await renderPreparedGenerationWithGrant(input);
      assertEquals(await next.text(), "rendered");
      assertEquals(events.slice(5), ["prepare", "start", "render", "render"]);
    } finally {
      await input.pool.close();
    }
  });

  it("shares exit cleanup and retains the graph until stop succeeds", async () => {
    const { input, events } = await preparedFixture();
    const identity = await resolveRenderGenerationIdentity(input.binding);
    let reportExit!: () => Promise<void>;
    let confirmed = false;
    const dispatch = {
      ...input.dispatch,
      createExecutor: () => ({
        ...input.dispatch.createExecutor(),
        async start(onExit: () => Promise<void>) {
          reportExit = onExit;
        },
        async stop() {
          if (!confirmed) throw new Error("unconfirmed stop");
        },
      }),
    };
    try {
      const first = await renderPreparedGenerationWithGrant({ ...input, dispatch });
      await first.text();
      const exit = reportExit();
      const duplicate = reportExit();
      await assertRejects(() => exit, Error, "unconfirmed stop");
      await assertRejects(() => duplicate, Error, "unconfirmed stop");
      await assertRejects(() => renderPreparedGenerationWithGrant(input), Error, "draining");
      assertEquals(events, ["prepare", "start", "render"]);
      confirmed = true;
      await input.pool.retire(identity);
      assertEquals(events, ["prepare", "start", "render", "release"]);
    } finally {
      confirmed = true;
      await input.pool.close();
    }
  });

  it("keeps a ready executor after a request error", async () => {
    const { input, events } = await preparedFixture();
    const dispatch = {
      ...input.dispatch,
      createExecutor() {
        const executor = input.dispatch.createExecutor();
        let first = true;
        return {
          ...executor,
          async start() {
            events.push("ready");
          },
          async render() {
            if (first) {
              first = false;
              throw new Error("page error");
            }
            return await executor.render();
          },
        };
      },
    };
    try {
      await assertRejects(
        () => renderPreparedGenerationWithGrant({ ...input, dispatch }),
        Error,
        "page error",
      );
      const response = await renderPreparedGenerationWithGrant(input);
      assertEquals(await response.text(), "rendered");
      assertEquals(events, ["prepare", "start", "ready", "render"]);
    } finally {
      await input.pool.close();
    }
  });

  it("preserves the supervisor receiver for both factory methods", async () => {
    const { input, events } = await preparedFixture();
    class Supervisor {
      readonly #source = input.dispatch;
      readonly maxConcurrentRenders = 2;
      readonly drainTimeoutMs = 0;
      readonly publicationTimeoutMs = this.#source.publicationTimeoutMs;
      readonly launchTimeoutMs = this.#source.launchTimeoutMs;
      createArtifacts() {
        return this.#source.createArtifacts();
      }
      createExecutor() {
        return this.#source.createExecutor();
      }
    }
    try {
      const response = await renderPreparedGenerationWithGrant({
        ...input,
        dispatch: new Supervisor(),
      });
      assertEquals(await response.text(), "rendered");
    } finally {
      await input.pool.close();
    }
    assertEquals(events, ["prepare", "start", "render", "stop", "release"]);
  });

  it("does not dispatch an aborted request after publication or release on a failed stop", async () => {
    const { input, events } = await preparedFixture();
    const abort = new AbortController();
    const artifacts = input.dispatch.createArtifacts();
    let stops = 0;
    try {
      await assertRejects(
        () =>
          renderPreparedGenerationWithGrant({
            ...input,
            request: new Request(input.request, { signal: abort.signal }),
            dispatch: {
              ...input.dispatch,
              createArtifacts: () => ({
                ...artifacts,
                prepare: async () => {
                  abort.abort(new Error("cancelled during publication"));
                  return await artifacts.prepare();
                },
              }),
              createExecutor: () => ({
                ...input.dispatch.createExecutor(),
                stop: async () => {
                  if (++stops === 1) throw new Error("unconfirmed exit");
                },
              }),
            },
          }),
        Error,
        "cancelled during publication",
      );
      await assertRejects(() => input.pool.close(), Error, "cleanup failed");
      assertEquals(events, ["prepare", "start"]);
    } finally {
      await input.pool.close();
    }
    assertEquals(stops, 2);
    assertEquals(events, ["prepare", "start", "release"]);
  });

  it("gates pool admission and preserves confirmed-stop artifact ownership", async () => {
    const fixture = await setup();
    const pool = new RenderGenerationPool({ maxGenerations: 1, maxConcurrentRenders: 1 });
    const events: string[] = [];
    const input = {
      ...fixture.input,
      request: new Request("https://example.test/"),
      pool,
      create: () => {
        events.push("create");
        return new RenderGeneration({
          maxConcurrentRenders: 1,
          drainTimeoutMs: 0,
          executor: {
            render: () => Promise.resolve(new Response("rendered")),
            stop: () => {
              events.push("stop");
              return Promise.resolve();
            },
          },
          releaseArtifacts: () => {
            events.push("release");
            return Promise.resolve();
          },
        });
      },
    };
    try {
      await assertRejects(() => renderWithGenerationGrant({ ...input, token: "invalid" }));
      assertEquals(events, []);
      const response = await renderWithGenerationGrant({ ...input, token: await fixture.sign() });
      assertEquals(await response.text(), "rendered");
      assertEquals(events, ["create"]);
    } finally {
      await pool.close();
    }
    assertEquals(events, ["create", "stop", "release"]);
  });
});

async function setup() {
  const keys = await generateKeyPair("RS256");
  const publicKey = await exportSPKI(keys.publicKey);
  const auth = createAuthProvider({});
  const identity = await resolveRenderGenerationIdentity(binding);
  const now = Math.floor(Date.now() / 1000);
  return {
    identity,
    now,
    input: { binding, publicKey, auth },
    async sign(
      changes: Record<string, unknown> = {},
      typ: string | null = "vf-render-generation+jwt",
    ) {
      return await new SignJWT({
        projectId: binding.projectId,
        environmentId: binding.environmentId,
        ...identity,
        tokenUse: "render_generation_grant",
        aud: "veryfront-renderer",
        iat: now,
        exp: now + 60,
        ...changes,
      }).setProtectedHeader({ alg: "RS256", ...(typ === null ? {} : { typ }) }).sign(
        keys.privateKey,
      );
    },
    verify(token: string, expected = binding) {
      return verifyRenderGenerationGrant({ token, binding: expected, publicKey, auth });
    },
  };
}

async function disconnectDuringStartup(
  input: Parameters<typeof renderPreparedGenerationWithGrant>[0],
  waiting: Promise<void>,
) {
  const abort = new AbortController();
  const request = new Request(input.request, { signal: abort.signal });
  const pending = renderPreparedGenerationWithGrant({ ...input, request });
  await withTimeoutThrow(Promise.race([waiting, pending]), 5000, "reach startup");
  abort.abort(new Error("disconnected"));
  await assertRejects(() => withTimeoutThrow(pending, 1000, "disconnect"), Error, "disconnected");
}

async function preparedFixture(maxConcurrentRenders = 2) {
  const fixture = await setup();
  const events: string[] = [];
  const captured: Record<keyof typeof binding, string> = { ...binding };
  const input = {
    ...fixture.input,
    binding: captured,
    request: new Request("https://example.test/"),
    token: await fixture.sign(),
    pool: new RenderGenerationPool({ maxGenerations: 1, maxConcurrentRenders }),
    dispatch: {
      maxConcurrentRenders: 2,
      drainTimeoutMs: 0,
      publicationTimeoutMs: 90_000,
      launchTimeoutMs: 90_000,
      createArtifacts: () => ({
        prepare: async () => {
          events.push("prepare");
          return {
            id: captured.artifactId,
            directory: "/graph",
            entrypointUrls: ["file:///graph/page.mjs"],
            fileCount: 1,
            entryCount: 1,
            byteLength: 10,
          };
        },
        release: async () => {
          events.push("release");
        },
      }),
      createExecutor: () => {
        events.push("start");
        return {
          start: async () => {},
          render: async () => {
            events.push("render");
            return new Response("rendered");
          },
          stop: async () => {
            events.push("stop");
          },
        };
      },
    },
  };
  return { input, events, fixture };
}
