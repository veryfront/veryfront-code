/**
 * EsbuildBundler smoke tests verify the adapter correctly invokes
 * esbuild and maps its results into the Bundler contract shape.
 *
 * @module extensions/ext-bundler-esbuild/esbuild-bundler.test
 */

import {
  assert,
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import process from "node:process";
import { createRequire } from "node:module";
import { Buffer } from "node:buffer";
import type { BuildContext } from "veryfront/extensions/bundler";

import {
  __getServiceGenerationForTests,
  __markEsbuildSourceDiagnosticForTests,
  __recordOwnershipErrorForTests,
  __resetOwnershipErrorForTests,
  __resetServiceRecoveryForTests,
  EsbuildBundler,
  isLiveEsbuildServiceProcess,
  MAX_SERVICE_RESTARTS,
} from "./esbuild-bundler.ts";
import { rebuildContextWithSignal } from "./context-build-lifecycle.ts";

const childProcess = createRequire(import.meta.url)("node:child_process") as {
  spawn: typeof import("node:child_process").spawn;
};
const OBSERVED_SERVICE_CLOSE_TIMEOUT_MS = 5_000;

type EsbuildServiceChild = ReturnType<typeof childProcess.spawn>;

interface ObservedEsbuildService {
  child: EsbuildServiceChild;
  closed: boolean;
  readonly close: Promise<void>;
}

function observeEsbuildService(
  child: EsbuildServiceChild,
  closeTimeoutMs = OBSERVED_SERVICE_CLOSE_TIMEOUT_MS,
): ObservedEsbuildService {
  const close = Promise.withResolvers<void>();
  let closeTimeout: ReturnType<typeof setTimeout> | undefined;
  const service: ObservedEsbuildService = {
    child,
    closed: false,
    get close() {
      if (!service.closed && closeTimeout === undefined) {
        closeTimeout = setTimeout(() => {
          close.reject(
            new Error(
              `Timed out after ${closeTimeoutMs}ms waiting for the observed esbuild service to close`,
            ),
          );
        }, closeTimeoutMs);
      }
      return close.promise;
    },
  };
  child.once("close", () => {
    if (closeTimeout !== undefined) clearTimeout(closeTimeout);
    service.closed = true;
    close.resolve();
  });
  return service;
}

function observeEsbuildServices(): {
  services: ObservedEsbuildService[];
  restore: () => void;
} {
  const previousSpawn = childProcess.spawn;
  const services: ObservedEsbuildService[] = [];
  const observingSpawn = ((...spawnArgs: unknown[]) => {
    const child = Reflect.apply(previousSpawn, childProcess, spawnArgs);
    const args = spawnArgs[1];
    if (
      Array.isArray(args) &&
      args.some((arg) => typeof arg === "string" && arg.startsWith("--service=")) &&
      args.includes("--ping")
    ) {
      services.push(observeEsbuildService(child));
    }
    return child;
  }) as typeof childProcess.spawn;
  childProcess.spawn = observingSpawn;

  return {
    services,
    restore() {
      if (childProcess.spawn === observingSpawn) childProcess.spawn = previousSpawn;
    },
  };
}

function createFakeEsbuildServiceChild(): {
  child: EsbuildServiceChild;
  close: () => void;
} {
  let closeListener: (() => void) | undefined;
  const child = {
    once(event: string | symbol, listener: () => void) {
      if (event === "close") closeListener = listener;
      return child;
    },
  };
  return {
    child: child as unknown as EsbuildServiceChild,
    close() {
      assertExists(closeListener);
      closeListener();
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("observed esbuild service close wait", () => {
  const closeTimeoutMs = 20;

  it("allows a healthy observed service to outlive the close timeout", async () => {
    const fake = createFakeEsbuildServiceChild();
    const service = observeEsbuildService(fake.child, closeTimeoutMs);

    await delay(closeTimeoutMs * 2);
    fake.close();

    await service.close;
    assertEquals(service.closed, true);
  });

  it("times out when an awaited service never closes", async () => {
    const fake = createFakeEsbuildServiceChild();
    const service = observeEsbuildService(fake.child, closeTimeoutMs);

    await assertRejects(
      () => service.close,
      Error,
      `Timed out after ${closeTimeoutMs}ms waiting for the observed esbuild service to close`,
    );
  });

  it("clears the close deadline when the service closes", async () => {
    const fake = createFakeEsbuildServiceChild();
    const service = observeEsbuildService(fake.child, 60_000);
    const close = service.close;

    fake.close();
    await close;

    assertEquals(service.closed, true);
  });
});

describe("EsbuildBundler.transform", () => {
  it("normalizes only trusted esbuild diagnostic accessors to an own marker", () => {
    const marker = Symbol.for("veryfront.bundler.esbuild-source-diagnostic");
    const failure = new Error("Transform failed");
    let errorsGetterReads = 0;
    Object.defineProperty(failure, "errors", {
      get() {
        errorsGetterReads++;
        return [{ location: { line: 1, column: 1 } }];
      },
    });
    const defineProperty = Object.defineProperty;
    const previousDefineProperty = Object.getOwnPropertyDescriptor(Object, "defineProperty");
    assertExists(previousDefineProperty);
    defineProperty(Object, "defineProperty", {
      ...previousDefineProperty,
      value: () => {
        throw new Error("poisoned Object.defineProperty");
      },
    });

    try {
      __markEsbuildSourceDiagnosticForTests(failure);
    } finally {
      defineProperty(Object, "defineProperty", previousDefineProperty);
    }

    assertEquals(errorsGetterReads, 1);
    assertEquals(Object.getOwnPropertyDescriptor(failure, marker)?.value, true);

    let locationGetterReads = 0;
    const accessorLocation = Object.defineProperty({}, "location", {
      get() {
        locationGetterReads++;
        return { line: 1, column: 1 };
      },
    });
    const untrustedLocation = new Error("Transform failed");
    Object.defineProperty(untrustedLocation, "errors", {
      get() {
        return [accessorLocation];
      },
    });

    __markEsbuildSourceDiagnosticForTests(untrustedLocation);

    assertEquals(locationGetterReads, 0);
    assertEquals(Object.getOwnPropertyDescriptor(untrustedLocation, marker), undefined);
  });

  it("compiles TS to JS", async () => {
    const bundler = new EsbuildBundler();
    try {
      const result = await bundler.transform({
        code: "const x: number = 1; export default x;",
        loader: "ts",
        format: "esm",
      });
      assertExists(result.code);
      assertEquals(result.code.includes("const x"), true);
      assertEquals(Array.isArray(result.warnings), true);
    } finally {
      await bundler.stop();
    }
  });

  it("strips types in tsx", async () => {
    const bundler = new EsbuildBundler();
    try {
      const result = await bundler.transform({
        code: "const x: number = 1;",
        loader: "ts",
      });
      // Type annotation should be gone
      assertEquals(result.code.includes(": number"), false);
    } finally {
      await bundler.stop();
    }
  });
});

describe("esbuild service lifecycle", () => {
  it("treats a Node-compatible child with unset exit fields as live", () => {
    assertEquals(
      isLiveEsbuildServiceProcess({
        killed: false,
        exitCode: undefined,
        signalCode: undefined,
      } as unknown as Pick<
        ReturnType<typeof childProcess.spawn>,
        "killed" | "exitCode" | "signalCode"
      >),
      true,
    );
  });
});

describe("abortable esbuild context lifecycle", () => {
  it("cancels active work and preserves the primary abort over cleanup failures", async () => {
    const controller = new AbortController();
    const rebuild = Promise.withResolvers<unknown>();
    const cancelCalled = Promise.withResolvers<void>();
    let disposed = false;
    const abortReason = new DOMException("deadline exceeded", "AbortError");
    const building = rebuildContextWithSignal({
      rebuild: () => rebuild.promise,
      cancel: () => {
        cancelCalled.resolve();
        rebuild.reject(new Error("esbuild rebuild cancelled"));
        return Promise.reject(new Error("cancel cleanup failed"));
      },
      dispose: () => {
        disposed = true;
        return Promise.reject(new Error("dispose cleanup failed"));
      },
    }, controller.signal);
    void building.catch(() => undefined);

    controller.abort(abortReason);
    await cancelCalled.promise;
    const error = await assertRejects(() => building);

    assertEquals(error, abortReason);
    assertEquals(disposed, true);
  });
});

describe("EsbuildBundler.stop", () => {
  it("does not return until the service fully closes", async () => {
    const serviceClosed = Promise.withResolvers<void>();
    const releaseCloseListener = Promise.withResolvers<void>();
    let closeListenerRegistered = false;
    const originalSpawn = childProcess.spawn;
    const interceptedSpawn = ((...spawnArgs: unknown[]) => {
      const child = Reflect.apply(originalSpawn, childProcess, spawnArgs);
      const originalOnce = child.once;
      child.once = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
        if (event === "close" && !closeListenerRegistered) {
          closeListenerRegistered = true;
          child.once = originalOnce;
          return Reflect.apply(originalOnce, child, [event, (...closeArgs: unknown[]) => {
            serviceClosed.resolve();
            void releaseCloseListener.promise.then(() => {
              Reflect.apply(listener, child, closeArgs);
            });
          }]);
        }
        return Reflect.apply(originalOnce, child, [event, listener]);
      }) as typeof child.once;
      childProcess.spawn = originalSpawn;
      return child;
    }) as typeof childProcess.spawn;
    childProcess.spawn = interceptedSpawn;

    const bundler = new EsbuildBundler();
    let stopping: Promise<void> | undefined;

    try {
      const result = await bundler.transform({
        code: "export const lifecycle: number = 1;",
        loader: "ts",
        format: "esm",
      });
      assertEquals(result.code.includes("lifecycle = 1"), true);
      assertEquals(closeListenerRegistered, true);

      let stopSettled = false;
      stopping = bundler.stop();
      void stopping.then(
        () => {
          stopSettled = true;
        },
        () => {
          stopSettled = true;
        },
      );

      await serviceClosed.promise;
      await Promise.resolve();
      assertEquals(stopSettled, false);

      releaseCloseListener.resolve();
      await stopping;
      assertEquals(stopSettled, true);
    } finally {
      releaseCloseListener.resolve();
      await stopping?.catch(() => undefined);
      try {
        await bundler.stop();
      } finally {
        if (childProcess.spawn === interceptedSpawn) childProcess.spawn = originalSpawn;
      }
    }
  });

  it("does not let concurrent work outlive shutdown", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();

    try {
      await bundler.transform({ code: "export const warm = true;", loader: "ts" });

      const transforming = bundler.transform({
        code: "export const duringShutdown: number = 1;",
        loader: "ts",
      });
      const stopping = bundler.stop();
      await Promise.all([transforming, stopping]);

      assertEquals(services.length >= 1, true);
      assertEquals(services.every((service) => service.closed), true);
    } finally {
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("waits for an in-flight bundle before shutdown", async () => {
    const buildStarted = Promise.withResolvers<void>();
    const releaseBuild = Promise.withResolvers<void>();
    const bundler = new EsbuildBundler();
    let bundling: Promise<Awaited<ReturnType<EsbuildBundler["bundle"]>>> | undefined;
    let stopping: Promise<void> | undefined;

    try {
      bundling = bundler.bundle({
        entryPoints: ["hold:entry"],
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "hold-build",
          setup(build) {
            build.onResolve({ filter: /^hold:/ }, () => ({
              path: "entry",
              namespace: "hold",
            }));
            build.onLoad({ filter: /.*/, namespace: "hold" }, async () => {
              buildStarted.resolve();
              await releaseBuild.promise;
              return { contents: "export const held = true;", loader: "ts" };
            });
          },
        }],
      });
      void bundling.catch(() => undefined);
      await buildStarted.promise;

      stopping = bundler.stop();
      releaseBuild.resolve();
      const [result] = await Promise.all([bundling, stopping]);

      assertExists(result.outputFiles[0]);
    } finally {
      releaseBuild.resolve();
      await bundling?.catch(() => undefined);
      await stopping?.catch(() => undefined);
      await bundler.stop();
    }
  });

  it("keeps re-entrant plugin work inside the shutdown barrier", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const pluginEntered = Promise.withResolvers<void>();
    const releasePlugin = Promise.withResolvers<void>();
    const nestedTransform = Promise.withResolvers<
      Awaited<ReturnType<EsbuildBundler["transform"]>>
    >();
    const bundler = new EsbuildBundler();
    let bundling: Promise<Awaited<ReturnType<EsbuildBundler["bundle"]>>> | undefined;
    let stopping: Promise<void> | undefined;

    try {
      await bundler.transform({ code: "export const warm = true;", loader: "ts" });

      bundling = bundler.bundle({
        entryPoints: ["nested:entry"],
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "nested-operation",
          setup(build) {
            build.onResolve({ filter: /^nested:/ }, () => ({
              path: "entry",
              namespace: "nested",
            }));
            build.onLoad({ filter: /.*/, namespace: "nested" }, async () => {
              pluginEntered.resolve();
              await releasePlugin.promise;
              void bundler.transform({
                code: "export const nested: number = 1;",
                loader: "ts",
              }).then(nestedTransform.resolve, nestedTransform.reject);
              return { contents: "export const outer = true;", loader: "ts" };
            });
          },
        }],
      });
      void bundling.catch(() => undefined);
      await pluginEntered.promise;

      stopping = bundler.stop();
      releasePlugin.resolve();
      const [bundleResult, transformResult] = await Promise.all([
        bundling,
        nestedTransform.promise,
        stopping,
      ]);

      assertExists(bundleResult.outputFiles[0]);
      assertEquals(transformResult.code.includes("nested = 1"), true);
      assertEquals(services.length >= 1, true);
      assertEquals(services.every((service) => service.closed), true);
    } finally {
      releasePlugin.resolve();
      await bundling?.catch(() => undefined);
      await stopping?.catch(() => undefined);
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("keeps context rebuild plugin work inside the shutdown barrier", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const pluginEntered = Promise.withResolvers<void>();
    const releasePlugin = Promise.withResolvers<void>();
    const nestedTransform = Promise.withResolvers<
      Awaited<ReturnType<EsbuildBundler["transform"]>>
    >();
    const bundler = new EsbuildBundler();
    let context: Awaited<ReturnType<EsbuildBundler["context"]>> | undefined;
    let rebuilding:
      | ReturnType<Awaited<ReturnType<EsbuildBundler["context"]>>["rebuild"]>
      | undefined;
    let stopping: Promise<void> | undefined;

    try {
      await bundler.transform({ code: "export const warm = true;", loader: "ts" });

      context = await bundler.context({
        entryPoints: ["nested-context:entry"],
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "nested-context-operation",
          setup(build) {
            build.onResolve({ filter: /^nested-context:/ }, () => ({
              path: "entry",
              namespace: "nested-context",
            }));
            build.onLoad({ filter: /.*/, namespace: "nested-context" }, async () => {
              pluginEntered.resolve();
              await releasePlugin.promise;
              void bundler.transform({
                code: "export const nestedContext: number = 1;",
                loader: "ts",
              }).then(nestedTransform.resolve, nestedTransform.reject);
              return { contents: "export const outer = true;", loader: "ts" };
            });
          },
        }],
      });
      rebuilding = context.rebuild();
      void rebuilding.catch(() => undefined);
      await pluginEntered.promise;

      stopping = bundler.stop();
      releasePlugin.resolve();
      const [rebuildResult, transformResult] = await Promise.all([
        rebuilding,
        nestedTransform.promise,
        stopping,
      ]);

      assertExists(rebuildResult.outputFiles[0]);
      assertEquals(transformResult.code.includes("nestedContext = 1"), true);
      assertEquals(services.length >= 1, true);
      assertEquals(services.every((service) => service.closed), true);
    } finally {
      releasePlugin.resolve();
      await rebuilding?.catch(() => undefined);
      await stopping?.catch(() => undefined);
      await context?.dispose().catch(() => undefined);
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("keeps one-shot plugin disposal work inside the shutdown barrier", async () => {
    const disposeStarted = Promise.withResolvers<void>();
    const releaseDisposal = Promise.withResolvers<void>();
    const nestedDone = Promise.withResolvers<void>();
    const bundler = new EsbuildBundler();
    let stopping: Promise<void> | undefined;
    let bundleResolved = false;
    let disposeObservedBundleResolved: boolean | undefined;
    let stopSettled = false;
    let nestedObservedStopSettled: boolean | undefined;

    try {
      await bundler.bundle({
        stdin: {
          contents: "export const outer = true;",
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "dispose-reentry",
          setup(build) {
            build.onDispose(async () => {
              disposeStarted.resolve();
              disposeObservedBundleResolved = bundleResolved;
              await releaseDisposal.promise;
              try {
                await bundler.transform({
                  code: "export const nested: number = 1;",
                  loader: "ts",
                });
                nestedObservedStopSettled = stopSettled;
                nestedDone.resolve();
              } catch (error) {
                nestedDone.reject(error);
                throw error;
              }
            });
          },
        }],
      });
      bundleResolved = true;

      await disposeStarted.promise;
      stopping = bundler.stop().then(() => {
        stopSettled = true;
      });
      releaseDisposal.resolve();
      await Promise.all([stopping, nestedDone.promise]);

      assertEquals(disposeObservedBundleResolved, true);
      assertEquals(nestedObservedStopSettled, false);
    } finally {
      releaseDisposal.resolve();
      await stopping?.catch(() => undefined);
      await bundler.stop();
    }
  });

  it("keeps context disposal work inside the shutdown barrier", async () => {
    const disposeStarted = Promise.withResolvers<void>();
    const releaseDisposal = Promise.withResolvers<void>();
    const nestedDone = Promise.withResolvers<void>();
    const bundler = new EsbuildBundler();
    let context: Awaited<ReturnType<EsbuildBundler["context"]>> | undefined;
    let stopping: Promise<void> | undefined;
    let contextDisposeResolved = false;
    let disposeObservedContextResolved: boolean | undefined;
    let stopSettled = false;
    let nestedObservedStopSettled: boolean | undefined;

    try {
      context = await bundler.context({
        stdin: {
          contents: "export const outerContext = true;",
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "context-dispose-reentry",
          setup(build) {
            build.onDispose(async () => {
              disposeStarted.resolve();
              disposeObservedContextResolved = contextDisposeResolved;
              await releaseDisposal.promise;
              try {
                await bundler.transform({
                  code: "export const nestedContextDispose: number = 1;",
                  loader: "ts",
                });
                nestedObservedStopSettled = stopSettled;
                nestedDone.resolve();
              } catch (error) {
                nestedDone.reject(error);
                throw error;
              }
            });
          },
        }],
      });

      await context.dispose();
      contextDisposeResolved = true;
      await disposeStarted.promise;
      stopping = bundler.stop().then(() => {
        stopSettled = true;
      });
      releaseDisposal.resolve();
      await Promise.all([stopping, nestedDone.promise]);

      assertEquals(disposeObservedContextResolved, true);
      assertEquals(nestedObservedStopSettled, false);
    } finally {
      releaseDisposal.resolve();
      await stopping?.catch(() => undefined);
      await context?.dispose().catch(() => undefined);
      await bundler.stop();
    }
  });

  it("keeps failed-build disposal work inside the shutdown barrier", async () => {
    const disposeStarted = Promise.withResolvers<void>();
    const releaseDisposal = Promise.withResolvers<void>();
    const nestedDone = Promise.withResolvers<void>();
    const bundler = new EsbuildBundler();
    let stopping: Promise<void> | undefined;
    let buildRejected = false;
    let disposeObservedBuildRejected: boolean | undefined;
    let stopSettled = false;
    let nestedObservedStopSettled: boolean | undefined;

    try {
      try {
        await bundler.bundle({
          stdin: {
            contents: "export const broken = ;",
            loader: "ts",
          },
          bundle: true,
          format: "esm",
          write: false,
          plugins: [{
            name: "failed-dispose-reentry",
            setup(build) {
              build.onDispose(async () => {
                disposeStarted.resolve();
                disposeObservedBuildRejected = buildRejected;
                await releaseDisposal.promise;
                try {
                  await bundler.transform({
                    code: "export const nestedAfterFailure: number = 1;",
                    loader: "ts",
                  });
                  nestedObservedStopSettled = stopSettled;
                  nestedDone.resolve();
                } catch (error) {
                  nestedDone.reject(error);
                  throw error;
                }
              });
            },
          }],
        });
      } catch {
        buildRejected = true;
      }

      assertEquals(buildRejected, true);
      await disposeStarted.promise;
      stopping = bundler.stop().then(() => {
        stopSettled = true;
      });
      releaseDisposal.resolve();
      await Promise.all([stopping, nestedDone.promise]);

      assertEquals(disposeObservedBuildRejected, true);
      assertEquals(nestedObservedStopSettled, false);
    } finally {
      releaseDisposal.resolve();
      await stopping?.catch(() => undefined);
      await bundler.stop();
    }
  });

  it("does not wait forever for disposal callbacks after plugin setup fails", async () => {
    const bundler = new EsbuildBundler();
    let disposeCalled = false;
    let setupError: unknown;

    try {
      try {
        await bundler.bundle({
          stdin: {
            contents: "export const setupFailure = true;",
            loader: "ts",
          },
          bundle: true,
          format: "esm",
          write: false,
          plugins: [{
            name: "setup-failure",
            setup(build) {
              build.onDispose(() => {
                disposeCalled = true;
              });
              throw new Error("intentional setup failure");
            },
          }],
        });
      } catch (error) {
        setupError = error;
      }

      assertEquals(setupError instanceof Error, true);
      assertStringIncludes((setupError as Error).message, "intentional setup failure");
      await bundler.stop();
      assertEquals(disposeCalled, false);
    } finally {
      await bundler.stop();
    }
  });

  it("reports asynchronous plugin disposal failures from shutdown", async () => {
    const bundler = new EsbuildBundler();
    let stopError: unknown;

    try {
      await bundler.bundle({
        stdin: {
          contents: "export const disposalFailure = true;",
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "disposal-failure",
          setup(build) {
            build.onDispose(async () => {
              await Promise.resolve();
              throw new Error("intentional disposal failure");
            });
          },
        }],
      });

      try {
        await bundler.stop();
      } catch (error) {
        stopError = error;
      }

      assertEquals(stopError instanceof Error, true);
      assertStringIncludes((stopError as Error).message, "Plugin disposal failed");
    } finally {
      await bundler.stop();
    }
  });

  it("rejects shutdown from inside an active plugin operation", async () => {
    const bundler = new EsbuildBundler();
    let stopError: unknown;

    try {
      const result = await bundler.bundle({
        entryPoints: ["nested-stop:entry"],
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "nested-stop",
          setup(build) {
            build.onResolve({ filter: /^nested-stop:/ }, () => ({
              path: "entry",
              namespace: "nested-stop",
            }));
            build.onLoad({ filter: /.*/, namespace: "nested-stop" }, async () => {
              try {
                await bundler.stop();
              } catch (error) {
                stopError = error;
              }
              return { contents: "export const outer = true;", loader: "ts" };
            });
          },
        }],
      });

      assertExists(result.outputFiles[0]);
      assertEquals(stopError instanceof Error, true);
      assertStringIncludes((stopError as Error).message, "active bundler operation");
    } finally {
      await bundler.stop();
    }
  });
});

describe("EsbuildBundler.bundle", () => {
  it("exposes native resolution to plugins", async () => {
    const bundler = new EsbuildBundler();
    let resolvedPath: string | undefined;
    try {
      const result = await bundler.bundle({
        stdin: {
          contents: 'import "resolve-contract:entry";',
          resolveDir: "/",
          sourcefile: "entry.ts",
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        platform: "node",
        write: false,
        plugins: [{
          name: "resolve-contract",
          setup(build) {
            build.onResolve({ filter: /^resolve-contract:/ }, async () => {
              assertExists(build.resolve);
              const resolved = await build.resolve("node:fs", {
                resolveDir: "/",
                kind: "import-statement",
              });
              resolvedPath = resolved.path;
              return { path: resolved.path, external: true };
            });
          },
        }],
      });

      assertEquals(resolvedPath, "node:fs");
      assertEquals(result.errors, []);
    } finally {
      await bundler.stop();
    }
  });

  it("awaits asynchronous plugin setup before starting the build", async () => {
    const bundler = new EsbuildBundler();
    try {
      const result = await bundler.bundle({
        entryPoints: ["async-setup:entry"],
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "async-setup",
          async setup(build) {
            await Promise.resolve();
            build.onResolve({ filter: /^async-setup:/ }, () => ({
              path: "entry",
              namespace: "async-setup",
            }));
            build.onLoad({ filter: /.*/, namespace: "async-setup" }, () => ({
              contents: "export const ready = true;",
              loader: "ts",
            }));
          },
        }],
      });

      assertExists(result.outputFiles[0]);
      assertStringIncludes(result.outputFiles[0]!.text, "ready");
    } finally {
      await bundler.stop();
    }
  });

  it("bundles a stdin entry into an in-memory output", async () => {
    const bundler = new EsbuildBundler();
    try {
      const result = await bundler.bundle({
        stdin: {
          contents: "export const hello = 'world';",
          resolveDir: ".",
          sourcefile: "entry.ts",
          loader: "ts",
        },
        bundle: true,
        write: false,
        format: "esm",
        platform: "neutral",
      });

      assertEquals(result.errors.length, 0);
      assertEquals(result.outputFiles.length, 1);
      const out = result.outputFiles[0]!;
      assertExists(out.text);
      assertEquals(out.text.includes("hello"), true);
    } finally {
      await bundler.stop();
    }
  });

  it("cancels an active context build through the contract signal", async () => {
    const bundler = new EsbuildBundler();
    const controller = new AbortController();
    const loadStarted = Promise.withResolvers<void>();
    const releaseLoad = Promise.withResolvers<void>();
    const abortReason = new DOMException("cancel requested", "AbortError");
    let bundling: Promise<Awaited<ReturnType<EsbuildBundler["bundle"]>>> | undefined;

    try {
      bundling = bundler.bundle({
        entryPoints: ["cancel:entry"],
        bundle: true,
        format: "esm",
        write: false,
        signal: controller.signal,
        plugins: [{
          name: "cancel-active-build",
          setup(build) {
            build.onResolve({ filter: /^cancel:/ }, () => ({
              path: "entry",
              namespace: "cancel",
            }));
            build.onLoad({ filter: /.*/, namespace: "cancel" }, async () => {
              loadStarted.resolve();
              await releaseLoad.promise;
              return { contents: "export default 1;", loader: "ts" };
            });
          },
        }],
      });
      void bundling.catch(() => undefined);
      await loadStarted.promise;
      controller.abort(abortReason);
      releaseLoad.resolve();

      const error = await assertRejects(() => bundling!);
      assertEquals(error, abortReason);
    } finally {
      releaseLoad.resolve();
      await bundling?.catch(() => undefined);
      await bundler.stop();
    }
  });
});

describe("EsbuildBundler plugin context", () => {
  const owner = new AsyncLocalStorage<string>();
  const callbacks = ["setup", "resolve", "load", "dispose"];

  /** Options whose plugin records the context each of its callbacks runs in. */
  function recording(seen: string[]): Parameters<EsbuildBundler["bundle"]>[0] {
    const record = (callback: string) => seen.push(`${callback}: ${owner.getStore()}`);
    return {
      entryPoints: ["context:entry"],
      bundle: true,
      write: false,
      plugins: [{
        name: "record-context",
        setup(build) {
          record("setup");
          build.onResolve({ filter: /^context:/ }, (args) => {
            record("resolve");
            return { path: args.path, namespace: "context" };
          });
          build.onLoad({ filter: /.*/, namespace: "context" }, () => {
            record("load");
            return { contents: "export {};", loader: "js" };
          });
          build.onDispose(() => void record("dispose"));
        },
      }],
    };
  }

  it("runs a plugin in the context of its own build", async () => {
    const bundler = new EsbuildBundler();
    await bundler.stop();
    try {
      for (const signal of [undefined, new AbortController().signal]) {
        const owners = ["first", "second", "third"];
        const seen = await Promise.all(owners.map((name) =>
          owner.run(name, async () => {
            const calls: string[] = [];
            await bundler.bundle({ ...recording(calls), signal });
            return calls;
          })
        ));
        await bundler.stop();
        assertEquals(
          seen,
          owners.map((name) => callbacks.map((callback) => `${callback}: ${name}`)),
        );
      }
    } finally {
      await bundler.stop();
    }
  });

  it("runs a plugin in the context that created its build context", async () => {
    const bundler = new EsbuildBundler();
    await bundler.stop();
    try {
      await owner.run("first", () => bundler.transform({ code: "1", loader: "js" }));
      const seen: string[] = [];
      const context = await owner.run("second", () => bundler.context(recording(seen)));
      await owner.run("first", () => context.rebuild());
      await owner.run("first", () => context.dispose());
      await bundler.stop();
      assertEquals(seen, callbacks.map((callback) => `${callback}: second`));
    } finally {
      await bundler.stop();
    }
  });

  it("keeps that context when another service takes over the build context", async () => {
    const observation = observeEsbuildServices();
    const bundler = new EsbuildBundler();
    try {
      const seen: string[] = [];
      const context = await owner.run("second", () => bundler.context(recording(seen)));
      await owner.run("first", () => context.rebuild());
      const service = observation.services[0]!;
      service.child.ref();
      service.child.kill("SIGKILL");
      await service.close;
      await owner.run("first", () => context.rebuild());
      await owner.run("first", () => context.dispose());
      await bundler.stop();
      assertEquals(observation.services.length, 2);
      assertEquals(
        seen,
        [...callbacks, ...callbacks].map((callback) => `${callback}: second`),
      );
    } finally {
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });
});

describe("ownership error cause", () => {
  afterEach(() => {
    __resetOwnershipErrorForTests();
  });

  it("adopts the underlying failure when the latch was set before it surfaced", () => {
    // The latch is created before the operation settles, so it starts without a
    // cause. Discarding the cause that arrives afterwards is what made every
    // real esbuild failure surface as a lifecycle problem instead.
    __resetOwnershipErrorForTests();
    __recordOwnershipErrorForTests();
    const error = __recordOwnershipErrorForTests(new Error("spawn ENOENT esbuild"));

    assertStringIncludes(error.message, "module-wide adapter");
    assertStringIncludes(error.message, "spawn ENOENT esbuild");
    assertEquals((error.cause as Error).message, "spawn ENOENT esbuild");
  });

  it("reports a cause supplied on the first record", () => {
    __resetOwnershipErrorForTests();
    const error = __recordOwnershipErrorForTests(new Error("binary missing"));

    assertStringIncludes(error.message, "binary missing");
    assertEquals((error.cause as Error).message, "binary missing");
  });

  it("keeps the first cause rather than overwriting it", () => {
    __resetOwnershipErrorForTests();
    __recordOwnershipErrorForTests(new Error("first failure"));
    const error = __recordOwnershipErrorForTests(new Error("second failure"));

    assertEquals((error.cause as Error).message, "first failure");
    assertStringIncludes(error.message, "first failure");
  });

  it("keeps the filesystem layout out of the reported cause", () => {
    // A compiled runtime resolves esbuild under a temp directory, and spawn
    // errors quote that path. The message is logged, so it must carry the
    // failure without the machine's layout.
    __resetOwnershipErrorForTests();
    const error = __recordOwnershipErrorForTests(
      new Error("spawn /tmp/veryfront-esbuild-0.28.1-c3fd/esbuild ENOENT"),
    );

    assertStringIncludes(error.message, "spawn esbuild ENOENT");
    assertEquals(error.message.includes("/tmp/"), false);
  });

  it("keeps a stack out of the reported cause", () => {
    __resetOwnershipErrorForTests();
    const error = __recordOwnershipErrorForTests(
      new Error("boom\n    at Object.create (file:///tmp/deno-compile/src/errors/types.ts:111:14)"),
    );

    assertStringIncludes(error.message, "boom");
    assertEquals(error.message.includes("types.ts"), false);
    assertEquals(error.message.includes("    at "), false);
  });

  it("stays usable when there is no underlying failure", () => {
    __resetOwnershipErrorForTests();
    const error = __recordOwnershipErrorForTests();

    assertStringIncludes(error.message, "module-wide adapter");
    assertEquals(error.cause, undefined);
  });
});

describe("EsbuildBundler service crash recovery", () => {
  beforeEach(() => {
    __resetServiceRecoveryForTests();
  });

  it("keeps serving independent work after spaced service exits", async () => {
    const observation = observeEsbuildServices();
    const bundler = new EsbuildBundler();
    const otherBundler = new EsbuildBundler();
    const original = Object.getOwnPropertyDescriptor(performance, "now");
    let clock = Math.ceil(performance.now());
    Object.defineProperty(performance, "now", { configurable: true, value: () => clock });
    try {
      await bundler.transform({ code: "export const seed = 0;" });
      for (let index = 0; index < MAX_SERVICE_RESTARTS + 2; index++) {
        clock += 5 * 60_000;
        const service = observation.services.at(-1)!;
        service.child.ref();
        service.child.kill("SIGKILL");
        await service.close;
        const result = await otherBundler.bundle({
          stdin: { contents: "export const healthy = 1;" },
          write: false,
          format: "esm",
        });
        assertStringIncludes(result.outputFiles[0]!.text, "healthy = 1");
      }
      assertEquals(observation.services.length, MAX_SERVICE_RESTARTS + 3);
    } finally {
      if (original) Object.defineProperty(performance, "now", original);
      else Reflect.deleteProperty(performance, "now");
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      await bundler.stop();
      observation.restore();
    }
  });

  it("resumes after the restart cooldown without clearing lifecycle state", async () => {
    const observation = observeEsbuildServices();
    const bundler = new EsbuildBundler();
    const original = Object.getOwnPropertyDescriptor(performance, "now");
    let clock = Math.ceil(performance.now());
    Object.defineProperty(performance, "now", { configurable: true, value: () => clock });
    try {
      await bundler.transform({ code: "export const seed = 0;" });
      for (let index = 0; index <= MAX_SERVICE_RESTARTS; index++) {
        const service = observation.services.at(-1)!;
        service.child.ref();
        service.child.kill("SIGKILL");
        await service.close;
        if (index < MAX_SERVICE_RESTARTS) {
          await bundler.transform({ code: "export const next = 1;" });
        }
      }
      await assertRejects(() => bundler.transform({ code: "export const refused = 1;" }));
      assertEquals(observation.services.length, MAX_SERVICE_RESTARTS + 1);
      const stopError = await assertRejects(() => bundler.stop());
      assertStringIncludes((stopError as Error).message, "restart cooldown");
      clock += 5 * 60_000 - 1;
      await assertRejects(() => bundler.transform({ code: "export const early = 1;" }));
      assertEquals(observation.services.length, MAX_SERVICE_RESTARTS + 1);
      clock += 1;
      const result = await bundler.transform({ code: "export const resumed = 1;" });
      assertStringIncludes(result.code, "resumed = 1");
      assertEquals(observation.services.length, MAX_SERVICE_RESTARTS + 2);
      // The first recovery already spent one restart from the replenished burst.
      for (let index = 1; index <= MAX_SERVICE_RESTARTS; index++) {
        const service = observation.services.at(-1)!;
        service.child.ref();
        service.child.kill("SIGKILL");
        await service.close;
        if (index < MAX_SERVICE_RESTARTS) {
          await bundler.transform({ code: "export const next = 1;" });
        }
      }
      await assertRejects(() => bundler.transform({ code: "export const bounded = 1;" }));
      assertEquals(observation.services.length, 2 * MAX_SERVICE_RESTARTS + 1);
    } finally {
      if (original) Object.defineProperty(performance, "now", original);
      else Reflect.deleteProperty(performance, "now");
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      await bundler.stop();
      observation.restore();
    }
  });

  for (const recoverThroughStop of [false, true]) {
    it(`restores a full burst after delayed recovery through ${recoverThroughStop ? "stop" : "transform"}`, async () => {
      const observation = observeEsbuildServices();
      const bundler = new EsbuildBundler();
      const original = Object.getOwnPropertyDescriptor(performance, "now");
      let clock = Math.ceil(performance.now());
      Object.defineProperty(performance, "now", { configurable: true, value: () => clock });
      const killService = async () => {
        const service = observation.services.at(-1)!;
        service.child.ref();
        service.child.kill("SIGKILL");
        await service.close;
      };
      try {
        await bundler.transform({ code: "export const seed = 0;" });
        await killService();
        clock += 5 * 60_000;
        if (recoverThroughStop) await bundler.stop();
        await bundler.transform({ code: "export const delayed = 1;" });
        clock += 24 * 60 * 60_000;
        for (let index = 0; index < MAX_SERVICE_RESTARTS; index++) {
          await killService();
          const result = await new EsbuildBundler().transform({
            code: "export const healthy = 1;",
          });
          assertStringIncludes(result.code, "healthy = 1");
        }
        await killService();
        const error = await assertRejects(() =>
          bundler.transform({ code: "export const bounded = 1;" })
        );
        assertStringIncludes((error as Error).message, "restart cooldown");
      } finally {
        if (original) Object.defineProperty(performance, "now", original);
        else Reflect.deleteProperty(performance, "now");
        await bundler.stop().catch(() => undefined);
        __resetServiceRecoveryForTests();
        await bundler.stop();
        observation.restore();
      }
    });
  }

  it("does not postpone burst recovery when an answer is refused", async () => {
    const observation = observeEsbuildServices();
    const bundler = new EsbuildBundler();
    const original = Object.getOwnPropertyDescriptor(performance, "now");
    let clock = Math.ceil(performance.now());
    Object.defineProperty(performance, "now", { configurable: true, value: () => clock });
    try {
      await bundler.transform({ code: "export const seed = 0;" });
      for (let index = 0; index < MAX_SERVICE_RESTARTS; index++) {
        const service = observation.services.at(-1)!;
        service.child.ref();
        service.child.kill("SIGKILL");
        await service.close;
        await bundler.transform({ code: "export const next = 1;" });
      }
      clock += 4 * 60_000;
      const refused = observation.services.at(-1)!;
      refused.child.ref();
      // An unreadable, tiny answer exercises the real guard without a large input.
      refused.child.stdout!.emit("data", Buffer.from([5, 0, 0, 0, 0, 0, 0, 0, 255]));
      await refused.close;
      await bundler.transform({ code: "export const afterAnswer = 1;" });
      clock += 60_000;
      const service = observation.services.at(-1)!;
      service.child.ref();
      service.child.kill("SIGKILL");
      await service.close;
      const result = await new EsbuildBundler().transform({ code: "export const healthy = 1;" });
      assertStringIncludes(result.code, "healthy = 1");
    } finally {
      if (original) Object.defineProperty(performance, "now", original);
      else Reflect.deleteProperty(performance, "now");
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      await bundler.stop();
      observation.restore();
    }
  });

  it("recovers with a fresh service after the managed service is killed externally", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();

    try {
      const first = await bundler.transform({
        code: "export const before: number = 1;",
        loader: "ts",
      });
      assertStringIncludes(first.code, "before = 1");
      assertEquals(services.length, 1);

      // The container runtime kills the service child (OOM/SIGKILL); the
      // adapter never receives an error from esbuild first. The child is
      // unref'd, so ref it to keep the loop alive for the close event.
      services[0]!.child.ref();
      services[0]!.child.kill("SIGKILL");
      await services[0]!.close;

      const second = await bundler.transform({
        code: "export const after: number = 2;",
        loader: "ts",
      });
      assertStringIncludes(second.code, "after = 2");
      assertEquals(services.length, 2);
    } finally {
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("treats an operation launched after service exit but before close as recoverable", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();
    const exitTransform = Promise.withResolvers<
      Awaited<ReturnType<EsbuildBundler["transform"]>>
    >();

    try {
      await bundler.transform({ code: "export const managed = true;", loader: "ts" });
      assertEquals(services.length, 1);

      const managedService = services[0]!;
      managedService.child.once("exit", () => {
        void bundler.transform({
          code: "export const duringExit: number = 1;",
          loader: "ts",
        }).then(exitTransform.resolve, exitTransform.reject);
      });
      managedService.child.ref();
      managedService.child.kill("SIGKILL");

      const exitResult = await exitTransform.promise;
      assertStringIncludes(exitResult.code, "duringExit = 1");
      await managedService.close;

      const later = await bundler.transform({
        code: "export const later: number = 2;",
        loader: "ts",
      });
      assertStringIncludes(later.code, "later = 2");
    } finally {
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("does not let stop complete before an operation waiting for recovery", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const loadStarted = Promise.withResolvers<void>();
    const releaseLoad = Promise.withResolvers<void>();
    const bundler = new EsbuildBundler();
    let bundling: Promise<Awaited<ReturnType<EsbuildBundler["bundle"]>>> | undefined;
    let recovering: Promise<Awaited<ReturnType<EsbuildBundler["transform"]>>> | undefined;
    let stopping: Promise<void> | undefined;
    const keepAlive = setInterval(() => {}, 1_000);

    try {
      await bundler.transform({ code: "export const managed = true;", loader: "ts" });
      assertEquals(services.length, 1);

      bundling = bundler.bundle({
        entryPoints: ["hold:entry"],
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "hold-recovery",
          setup(build) {
            build.onResolve({ filter: /^hold:/ }, () => ({
              path: "entry",
              namespace: "hold",
            }));
            build.onLoad({ filter: /.*/, namespace: "hold" }, async () => {
              loadStarted.resolve();
              await releaseLoad.promise;
              return { contents: "export const held = true;", loader: "ts" };
            });
          },
        }],
      });
      void bundling.catch(() => undefined);
      await loadStarted.promise;

      const managedService = services[0]!;
      managedService.child.ref();
      managedService.child.kill("SIGKILL");
      await managedService.close;

      recovering = bundler.transform({
        code: "export const recovered: number = 1;",
        loader: "ts",
      });

      let stopSettled = false;
      stopping = bundler.stop();
      void stopping.then(
        () => {
          stopSettled = true;
        },
        () => {
          stopSettled = true;
        },
      );
      await Promise.resolve();
      assertEquals(stopSettled, false);

      releaseLoad.resolve();
      await bundling.catch(() => undefined);
      const result = await recovering;
      assertStringIncludes(result.code, "recovered = 1");
      await stopping;

      assertEquals(services.length, 2);
      assertEquals(services[1]!.closed, true);
    } finally {
      clearInterval(keepAlive);
      releaseLoad.resolve();
      await bundling?.catch(() => undefined);
      await recovering?.catch(() => undefined);
      await stopping?.catch(() => undefined);
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("recreates a captured build context after managed service crash recovery", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();
    let ctx: BuildContext | undefined;

    try {
      ctx = await bundler.context({
        stdin: {
          contents: "export const fromContext: number = 1;",
          sourcefile: "entry.ts",
          loader: "ts",
        },
        bundle: false,
        format: "esm",
        write: false,
      });
      const first = await ctx.rebuild();
      assertStringIncludes(first.outputFiles[0]!.text, "fromContext = 1");
      assertEquals(services.length, 1);

      const managedService = services[0]!;
      managedService.child.ref();
      managedService.child.kill("SIGKILL");
      await managedService.close;

      const recovered = await bundler.transform({
        code: "export const recovered: number = 2;",
        loader: "ts",
      });
      assertStringIncludes(recovered.code, "recovered = 2");

      const rebuilt = await ctx.rebuild();
      assertStringIncludes(rebuilt.outputFiles[0]!.text, "fromContext = 1");
      assertEquals(services.length, 2);
    } finally {
      await ctx?.dispose().catch(() => undefined);
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("keeps the service when a caller cancels a build", async () => {
    const bundler = new EsbuildBundler();
    const generation = __getServiceGenerationForTests();
    const loadStarted = Promise.withResolvers<void>();
    const cancelling = new AbortController();
    const reason = new Error("The service was stopped by its owner");

    try {
      const bundling = bundler.bundle({
        stdin: { contents: 'import "held:entry";', loader: "ts" },
        bundle: true,
        write: false,
        signal: cancelling.signal,
        plugins: [{
          name: "held",
          setup(build) {
            build.onResolve({ filter: /^held:/ }, () => ({ path: "entry", namespace: "held" }));
            build.onLoad({ filter: /.*/, namespace: "held" }, async () => {
              loadStarted.resolve();
              await new Promise((resolve) => cancelling.signal.addEventListener("abort", resolve));
              return { contents: "export {};", loader: "ts" };
            });
          },
        }],
      });
      const failing = assertRejects(() => bundling, Error, reason.message);
      await loadStarted.promise;
      cancelling.abort(reason);
      await failing;
      await bundler.transform({ code: "export const next = 1;", loader: "ts" });
      assertEquals(__getServiceGenerationForTests(), generation);
    } finally {
      await bundler.stop();
    }
  });

  for (const isReported of [true, false]) {
    const moment = isReported ? "" : " before its process reports that it ended";
    it(`cleans up a plugin after the caller learns that the service was lost${moment}`, async () => {
      const observation = observeEsbuildServices();
      const { services } = observation;
      const bundler = new EsbuildBundler();
      const loadStarted = Promise.withResolvers<void>();
      const releaseLoad = Promise.withResolvers<void>();
      const events: string[] = [];
      // The streams of the service do not keep the test running.
      const keepAlive = setInterval(() => {}, 1_000);

      try {
        const bundling = bundler.bundle({
          stdin: { contents: 'import "held:entry";', loader: "ts" },
          bundle: true,
          format: "esm",
          write: false,
          plugins: [{
            name: "held",
            setup(build) {
              build.onResolve({ filter: /^held:/ }, () => ({ path: "entry", namespace: "held" }));
              build.onLoad({ filter: /.*/, namespace: "held" }, async () => {
                loadStarted.resolve();
                await releaseLoad.promise;
                return { contents: "export {};", loader: "ts" };
              });
              build.onDispose(() => {
                events.push("cleaned up");
                throw new Error("clean-up failed");
              });
            },
          }],
        }).catch((error: unknown) => {
          events.push("build failed");
          return error as Error;
        });
        await loadStarted.promise;
        const managedService = services[0]!;
        managedService.child.ref();
        if (isReported) {
          managedService.child.kill("SIGKILL");
          await managedService.close;
        } else {
          process.kill(managedService.child.pid!, "SIGKILL");
        }
        releaseLoad.resolve();

        const error = await bundling as Error;
        assert(!error.message.includes("disposal"), error.message);
        // The next build waits for the clean-up, and shutdown reports that it failed.
        await bundler.transform({ code: "export const next = 1;", loader: "ts" });
        assertEquals(events, ["build failed", "cleaned up"]);
        await assertRejects(() => bundler.stop(), Error, "Plugin disposal failed");
      } finally {
        clearInterval(keepAlive);
        releaseLoad.resolve();
        await bundler.stop().catch(() => undefined);
        __resetServiceRecoveryForTests();
        try {
          await bundler.stop();
        } finally {
          observation.restore();
        }
      }
    });
  }

  it("disposes stale plugin resources before recreating a crashed context", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();
    let ctx: BuildContext | undefined;
    let activeResources = 0;
    let setupCount = 0;
    let disposeCount = 0;

    try {
      ctx = await bundler.context({
        stdin: {
          contents: "export const pluginContext: number = 1;",
          sourcefile: "entry.ts",
          loader: "ts",
        },
        bundle: false,
        format: "esm",
        write: false,
        plugins: [{
          name: "exclusive-plugin-resource",
          setup(build) {
            setupCount += 1;
            activeResources += 1;
            build.onDispose(() => {
              activeResources -= 1;
              disposeCount += 1;
            });
          },
        }],
      });
      await ctx.rebuild();
      assertEquals(activeResources, 1);
      assertEquals(setupCount, 1);
      assertEquals(disposeCount, 0);

      const managedService = services[0]!;
      managedService.child.ref();
      managedService.child.kill("SIGKILL");
      await managedService.close;

      await bundler.transform({ code: "export const recovered = true;", loader: "ts" });
      await ctx.rebuild();

      assertEquals(setupCount, 2);
      assertEquals(disposeCount, 1);
      assertEquals(activeResources, 1);
    } finally {
      await ctx?.dispose().catch(() => undefined);
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("disposes stale plugin resources when disposing a crashed context without rebuilding", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();
    let ctx: BuildContext | undefined;
    let activeResources = 0;
    let disposeCount = 0;

    try {
      ctx = await bundler.context({
        stdin: {
          contents: "export const disposeOnlyContext: number = 1;",
          sourcefile: "entry.ts",
          loader: "ts",
        },
        bundle: false,
        format: "esm",
        write: false,
        plugins: [{
          name: "dispose-only-plugin-resource",
          setup(build) {
            activeResources += 1;
            build.onDispose(() => {
              activeResources -= 1;
              disposeCount += 1;
            });
          },
        }],
      });
      await ctx.rebuild();
      assertEquals(activeResources, 1);
      assertEquals(disposeCount, 0);

      const managedService = services[0]!;
      managedService.child.ref();
      managedService.child.kill("SIGKILL");
      await managedService.close;

      await ctx.dispose();
      ctx = undefined;

      assertEquals(disposeCount, 1);
      assertEquals(activeResources, 0);
    } finally {
      await ctx?.dispose().catch(() => undefined);
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("does not surface stale plugin disposal errors while cleaning up a later crashed context", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();
    let crashingContext: BuildContext | undefined;
    let disposeCount = 0;
    const releaseFailedDisposal = Promise.withResolvers<void>();
    const staleDisposalRecorded = Promise.withResolvers<void>();

    try {
      await bundler.bundle({
        stdin: { contents: "export const failingDispose = true;", loader: "ts" },
        bundle: true,
        format: "esm",
        write: false,
        plugins: [{
          name: "failing-dispose-resource",
          setup(build) {
            build.onDispose(async () => {
              await releaseFailedDisposal.promise;
              try {
                throw new Error("first disposal failed");
              } finally {
                staleDisposalRecorded.resolve();
              }
            });
          },
        }],
      });
      releaseFailedDisposal.resolve();
      await staleDisposalRecorded.promise;
      await Promise.resolve();

      crashingContext = await bundler.context({
        stdin: {
          contents: "export const laterCrashedContext: number = 1;",
          sourcefile: "later.ts",
          loader: "ts",
        },
        bundle: false,
        format: "esm",
        write: false,
        plugins: [{
          name: "later-dispose-resource",
          setup(build) {
            build.onDispose(() => {
              disposeCount += 1;
            });
          },
        }],
      });
      await crashingContext.rebuild();

      const managedService = services[services.length - 1]!;
      managedService.child.ref();
      managedService.child.kill("SIGKILL");
      await managedService.close;

      await crashingContext.dispose();
      crashingContext = undefined;

      assertEquals(disposeCount, 1);
    } finally {
      releaseFailedDisposal.resolve();
      await crashingContext?.dispose().catch(() => undefined);
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("waits for plugin cleanup after a context refresh fails and a later retry succeeds", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();
    let ctx: BuildContext | undefined;
    let setupCount = 0;
    let disposeCount = 0;
    let rejectNextSetup = false;
    const retryDisposalStarted = Promise.withResolvers<void>();
    let finishRetryDisposal: (() => void) | undefined;

    try {
      ctx = await bundler.context({
        stdin: {
          contents: "export const retryContext: number = 1;",
          sourcefile: "retry.ts",
          loader: "ts",
        },
        bundle: false,
        format: "esm",
        write: false,
        plugins: [{
          name: "refresh-retry-dispose-resource",
          setup(build) {
            setupCount += 1;
            const generation = setupCount;
            if (rejectNextSetup) {
              rejectNextSetup = false;
              throw new Error("refresh setup failed");
            }
            build.onDispose(() => {
              if (generation !== 3) {
                disposeCount += 1;
                return;
              }
              retryDisposalStarted.resolve();
              return new Promise<void>((resolve) => {
                finishRetryDisposal = () => {
                  disposeCount += 1;
                  resolve();
                };
              });
            });
          },
        }],
      });
      await ctx.rebuild();
      assertEquals(setupCount, 1);

      const firstService = services[0]!;
      firstService.child.ref();
      firstService.child.kill("SIGKILL");
      await firstService.close;
      await bundler.transform({ code: "export const afterFirstCrash = true;", loader: "ts" });

      rejectNextSetup = true;
      await assertRejects(() => ctx!.rebuild(), Error, "refresh setup failed");
      assertEquals(disposeCount, 1);

      const secondService = services[services.length - 1]!;
      secondService.child.ref();
      secondService.child.kill("SIGKILL");
      await secondService.close;
      await bundler.transform({ code: "export const afterSecondCrash = true;", loader: "ts" });

      const rebuilt = await ctx.rebuild();
      assertStringIncludes(rebuilt.outputFiles[0]!.text, "retryContext = 1");
      assertEquals(setupCount, 3);

      const disposing = ctx.dispose();
      ctx = undefined;
      await retryDisposalStarted.promise;
      assertEquals(disposeCount, 1);
      finishRetryDisposal?.();
      await disposing;
      assertEquals(disposeCount, 2);
    } finally {
      finishRetryDisposal?.();
      await ctx?.dispose().catch(() => undefined);
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("refuses further restarts while the burst budget is exhausted", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();

    try {
      await bundler.transform({ code: "export const seed: number = 0;", loader: "ts" });

      for (let restart = 1; restart <= MAX_SERVICE_RESTARTS; restart++) {
        const current = services[services.length - 1]!;
        current.child.ref();
        current.child.kill("SIGKILL");
        await current.close;

        const result = await bundler.transform({
          code: `export const retry${restart}: number = ${restart};`,
          loader: "ts",
        });
        assertStringIncludes(result.code, `retry${restart} = ${restart}`);
      }
      assertEquals(services.length, MAX_SERVICE_RESTARTS + 1);

      const last = services[services.length - 1]!;
      last.child.ref();
      last.child.kill("SIGKILL");
      await last.close;

      const error = await assertRejects(() =>
        bundler.transform({ code: "export const exhausted = true;", loader: "ts" })
      );
      assertStringIncludes((error as Error).message, "restart cooldown");
      assertStringIncludes((error as Error).message, "exited unexpectedly");

      // Further calls in the same burst keep rejecting without respawns.
      await assertRejects(() =>
        bundler.transform({ code: "export const still = true;", loader: "ts" })
      );
      assertEquals(services.length, MAX_SERVICE_RESTARTS + 1);
    } finally {
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("charges losses cleared by stop against the restart budget", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();

    try {
      await bundler.transform({ code: "export const seed: number = 0;", loader: "ts" });

      for (let restart = 1; restart <= MAX_SERVICE_RESTARTS; restart++) {
        const current = services[services.length - 1]!;
        current.child.ref();
        current.child.kill("SIGKILL");
        await current.close;

        await bundler.stop();
        const recovered = await bundler.transform({
          code: `export const stopReset${restart}: number = ${restart};`,
          loader: "ts",
        });
        assertStringIncludes(recovered.code, `stopReset${restart} = ${restart}`);
      }

      const exhausted = services[services.length - 1]!;
      exhausted.child.ref();
      exhausted.child.kill("SIGKILL");
      await exhausted.close;

      const stopError = await assertRejects(() => bundler.stop());
      assertStringIncludes((stopError as Error).message, "restart cooldown");
      assertStringIncludes((stopError as Error).message, "exited unexpectedly");

      await assertRejects(() =>
        bundler.transform({ code: "export const afterStopBudget = true;", loader: "ts" })
      );
      assertEquals(services.length, MAX_SERVICE_RESTARTS + 1);
    } finally {
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("allows the final budgeted stop loss before the child close event clears tracking", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();
    let finalStop: Promise<void> | undefined;
    const finalStopStarted = Promise.withResolvers<void>();

    try {
      await bundler.transform({ code: "export const seed: number = 0;", loader: "ts" });

      for (let restart = 1; restart < MAX_SERVICE_RESTARTS; restart++) {
        const current = services[services.length - 1]!;
        current.child.ref();
        current.child.kill("SIGKILL");
        await current.close;

        await bundler.stop();
        const recovered = await bundler.transform({
          code: `export const stopReset${restart}: number = ${restart};`,
          loader: "ts",
        });
        assertStringIncludes(recovered.code, `stopReset${restart} = ${restart}`);
      }

      const finalBudgeted = services[services.length - 1]!;
      finalBudgeted.child.once("exit", () => {
        finalStop = bundler.stop();
        finalStopStarted.resolve();
      });
      finalBudgeted.child.ref();
      finalBudgeted.child.kill("SIGKILL");

      await finalStopStarted.promise;
      await finalStop;
      await finalBudgeted.close;

      const recovered = await bundler.transform({
        code: "export const afterFinalStopLoss: number = 3;",
        loader: "ts",
      });
      assertStringIncludes(recovered.code, "afterFinalStopLoss = 3");

      const exhausted = services[services.length - 1]!;
      exhausted.child.ref();
      exhausted.child.kill("SIGKILL");
      await exhausted.close;

      const stopError = await assertRejects(() => bundler.stop());
      assertStringIncludes((stopError as Error).message, "restart cooldown");
      assertStringIncludes((stopError as Error).message, "exited unexpectedly");
    } finally {
      await finalStop?.catch(() => undefined);
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });

  it("preserves exhaustion when stop observes a closed lost service", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const bundler = new EsbuildBundler();

    try {
      await bundler.transform({ code: "export const seed: number = 0;", loader: "ts" });

      for (let restart = 1; restart <= MAX_SERVICE_RESTARTS; restart++) {
        const current = services[services.length - 1]!;
        current.child.ref();
        current.child.kill("SIGKILL");
        await current.close;

        await bundler.transform({
          code: `export const retry${restart}: number = ${restart};`,
          loader: "ts",
        });
      }

      const exhausted = services[services.length - 1]!;
      exhausted.child.ref();
      exhausted.child.kill("SIGKILL");
      await exhausted.close;

      const stopError = await assertRejects(() => bundler.stop());
      assertStringIncludes((stopError as Error).message, "restart cooldown");
      assertStringIncludes((stopError as Error).message, "exited unexpectedly");

      await assertRejects(() =>
        bundler.transform({ code: "export const afterStop = true;", loader: "ts" })
      );
      assertEquals(services.length, MAX_SERVICE_RESTARTS + 1);
    } finally {
      await bundler.stop().catch(() => undefined);
      __resetServiceRecoveryForTests();
      try {
        await bundler.stop();
      } finally {
        observation.restore();
      }
    }
  });
});

describe("EsbuildBundler unsupported lifecycle ownership", () => {
  beforeEach(() => {
    __resetServiceRecoveryForTests();
  });

  it("rejects recovery when a raw service replaces a killed managed service", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const rawEsbuild = await import("esbuild");
    const bundler = new EsbuildBundler();

    try {
      await bundler.transform({ code: "export const managed = true;", loader: "ts" });
      assertEquals(services.length, 1);

      const managedService = services[0]!;
      managedService.child.ref();
      managedService.child.kill("SIGKILL");
      await managedService.close;

      await rawEsbuild.stop();
      await rawEsbuild.transform("export const foreign = true;");
      assertEquals(services.length, 2);
      const foreignService = services[1]!;

      const error = await assertRejects(() =>
        bundler.transform({ code: "export const takeover = true;", loader: "ts" })
      );
      assertStringIncludes((error as Error).message, "module-wide adapter");

      const stopError = await assertRejects(() => bundler.stop());
      assertStringIncludes((stopError as Error).message, "module-wide adapter");
      assertEquals(foreignService.closed, false);
    } finally {
      __resetServiceRecoveryForTests();
      await bundler.stop().catch(() => undefined);
      for (const service of services) service.child.ref();
      try {
        await rawEsbuild.stop();
        await Promise.all(services.map((service) => service.close));
      } finally {
        for (const service of services) service.child.unref();
        observation.restore();
      }
    }
  });

  it("rejects shutdown when a raw service replaces a killed managed service", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const rawEsbuild = await import("esbuild");
    const bundler = new EsbuildBundler();

    try {
      await bundler.transform({ code: "export const managed = true;", loader: "ts" });
      const managedService = services[0]!;
      managedService.child.ref();
      managedService.child.kill("SIGKILL");
      await managedService.close;

      await rawEsbuild.stop();
      await rawEsbuild.transform("export const external = true;");
      const foreignService = services[services.length - 1]!;

      const error = await assertRejects(() => bundler.stop());
      assertStringIncludes((error as Error).message, "module-wide adapter");
      assertEquals(foreignService.closed, false);

      await assertRejects(() =>
        bundler.transform({
          code: "export const stillForeign = true;",
          loader: "ts",
        })
      );
    } finally {
      await bundler.stop().catch(() => undefined);
      for (const service of services) service.child.ref();
      try {
        await rawEsbuild.stop();
        await Promise.all(services.map((service) => service.close));
      } finally {
        for (const service of services) service.child.unref();
        observation.restore();
      }
    }
  });

  it("still rejects operations that reuse a service started before the adapter", async () => {
    const observation = observeEsbuildServices();
    const { services } = observation;
    const rawEsbuild = await import("esbuild");
    const bundler = new EsbuildBundler();
    let ownershipError: unknown;

    try {
      // A foreign service the adapter never captured: it was started while
      // the spawn interceptor was not installed, so it can never be owned.
      await rawEsbuild.transform("export const external = true;");

      try {
        await bundler.transform({ code: "export const mine = true;", loader: "ts" });
      } catch (error) {
        ownershipError = error;
      }
      assertEquals(ownershipError instanceof Error, true);
      assertStringIncludes((ownershipError as Error).message, "module-wide adapter");
    } finally {
      __resetServiceRecoveryForTests();
      await bundler.stop().catch(() => undefined);
      for (const service of services) service.child.ref();
      try {
        await rawEsbuild.stop();
        await Promise.all(services.map((service) => service.close));
      } finally {
        for (const service of services) service.child.unref();
        observation.restore();
      }
    }
  });
});
