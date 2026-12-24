import "#veryfront/schemas/_test-setup.ts";
import {
  IMPORT_RESOLUTION_ERROR,
  INVALID_ARGUMENT,
  MODULE_NOT_FOUND,
  TIMEOUT_ERROR,
  VeryfrontError,
} from "#veryfront/errors";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { join, resolve } from "#veryfront/compat/path";
import { MAX_TIMER_DELAY_MS } from "#veryfront/utils/timer.ts";
import { getRuntimeModuleLoader } from "#veryfront/platform/adapters/module-loader.ts";
import type { RuntimeAdapter, RuntimeModuleReference } from "#veryfront/platform/adapters/base.ts";
import { resolveRenderGenerationIdentity } from "./render-generation-binding.ts";
import {
  createPreparedRenderModuleLoader,
  type PreparedRenderModuleLoaderOptions,
  revokePreparedRenderImports,
} from "./prepared-module-loader.ts";

const projectDir = resolve("/prepared-project");
const binding = () => ({
  projectId: "project",
  environmentId: "preview",
  sourceSnapshotId: "source-one",
  configurationId: "configuration-one",
  dependencySnapshotId: "dependencies-one",
  artifactId: "artifacts-one",
  frameworkId: "framework-one",
  runtimeId: "runtime-one",
  executionPolicyId: "policy-one",
});
const options = (): PreparedRenderModuleLoaderOptions => ({
  binding: binding(),
  projectDir,
  maxEntries: 8,
  sources: {},
  packages: {},
});

describe("prepared render module loader", () => {
  it("uses the existing adapter capability and generation identity without eager imports", async () => {
    let imports = 0;
    const module = { default: "prepared page" };
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      sources: {
        "app/page.tsx": async () => {
          imports++;
          return module;
        },
      },
    });
    assertEquals(loader.identity, await resolveRenderGenerationIdentity(binding()));
    assertEquals(Object.isFrozen(loader), true);
    assertEquals(imports, 0);
    const captured = getRuntimeModuleLoader({ moduleLoader: loader } as unknown as RuntimeAdapter)!;
    assertStrictEquals(
      await captured.importModule({ kind: "source", path: join(projectDir, "app/page.tsx") }),
      module,
    );
    assertEquals(imports, 1);
  });

  it("keeps source and package names separate", async () => {
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      sources: { react: async () => ({ kind: "source" }) },
      packages: { react: async () => ({ kind: "package" }) },
    });
    assertEquals(await loader.importModule({ kind: "source", path: join(projectDir, "react") }), {
      kind: "source",
    });
    assertEquals(await loader.importModule({ kind: "package", specifier: "react" }), {
      kind: "package",
    });
  });

  it("captures binding, root and callback tables before yielding", async () => {
    const input = {
      ...options(),
      sources: { "app/page.tsx": async () => ({ value: "original" }) },
    };
    const pending = createPreparedRenderModuleLoader(input);
    input.sources["app/page.tsx"] = async () => ({ value: "replaced" });
    input.projectDir = resolve("/other-project");
    Object.assign(input.binding, { artifactId: "mutated" });
    input.binding = { ...binding(), artifactId: "other" };
    const loader = await pending;
    assertEquals(loader.identity, await resolveRenderGenerationIdentity(binding()));
    assertEquals(
      await loader.importModule({ kind: "source", path: join(projectDir, "app/page.tsx") }),
      { value: "original" },
    );
  });

  it("rejects absent imports without invoking another callback", async () => {
    let imports = 0;
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      packages: {
        react: async () => {
          imports++;
          return {};
        },
      },
    });
    for (
      const reference of [
        { kind: "package", specifier: "missing" },
        { kind: "package", specifier: "toString" },
        { kind: "source", path: join(projectDir, "missing.ts") },
      ] as const
    ) {
      const error = await assertRejects(() => loader.importModule(reference), VeryfrontError);
      assert(error instanceof VeryfrontError);
      assertEquals(error.slug, MODULE_NOT_FOUND.slug);
    }
    assertEquals(imports, 0);
  });

  it("rejects escaped and malformed references", async () => {
    const loader = await createPreparedRenderModuleLoader(options());
    for (
      const reference of [
        { kind: "source", path: join(projectDir, "../other/page.tsx") },
        { kind: "source", path: "../page.tsx" },
        { kind: "source", path: "app//page.tsx" },
        { kind: "source", path: "app/page.tsx\u0000" },
        { kind: "package", specifier: "" },
        { kind: "package", specifier: "x".repeat(4097) },
        { kind: "unknown", path: "app/page.tsx" },
        null,
      ]
    ) {
      const error = await assertRejects(
        () => loader.importModule(reference as RuntimeModuleReference),
        VeryfrontError,
      );
      assert(error instanceof VeryfrontError);
      assertEquals(error.slug, INVALID_ARGUMENT.slug);
    }
  });

  it("bounds the combined table size and rejects noncanonical source names", async () => {
    const invalidOptions: PreparedRenderModuleLoaderOptions[] = [
      { ...options(), maxEntries: 0 },
      { ...options(), maxEntries: 1.5 },
      {
        ...options(),
        maxEntries: 1,
        sources: { page: async () => ({}) },
        packages: { react: async () => ({}) },
      },
      { ...options(), projectDir: "relative" },
      { ...options(), sources: { "../page.tsx": async () => ({}) } },
      { ...options(), sources: { "app//page.tsx": async () => ({}) } },
    ];
    for (const input of invalidOptions) {
      await assertRejects(() => createPreparedRenderModuleLoader(input), VeryfrontError);
    }
    await createPreparedRenderModuleLoader({
      ...options(),
      maxEntries: 1,
      sources: { page: async () => ({}) },
    });
  });

  it("rejects option, table, callback and reference hooks without running them", async () => {
    let hooks = 0;
    const trap = () => {
      hooks++;
      throw new Error("Unexpected hook");
    };
    const sources = Object.defineProperty({}, "page.ts", { enumerable: true, get: trap });
    for (
      const input of [
        new Proxy(options(), { get: trap, getOwnPropertyDescriptor: trap }),
        {
          ...options(),
          get sources() {
            return trap();
          },
        },
        { ...options(), sources },
        { ...options(), sources: new Proxy({}, { ownKeys: trap }) },
        { ...options(), sources: { page: new Proxy(async () => ({}), { apply: trap }) } },
      ]
    ) await assertRejects(() => createPreparedRenderModuleLoader(input), VeryfrontError);
    const loader = await createPreparedRenderModuleLoader(options());
    await assertRejects(
      () =>
        loader.importModule(
          new Proxy({ kind: "package", specifier: "react" }, {
            get: trap,
          }) as RuntimeModuleReference,
        ),
      VeryfrontError,
    );
    assertEquals(hooks, 0);
  });

  it("retains the exact importer result and failure without a second resolver", async () => {
    const failure = new Error("Synthetic import failure");
    let calls = 0;
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      packages: {
        broken: async () => {
          calls++;
          throw failure;
        },
      },
    });
    assertStrictEquals(
      await assertRejects(() => loader.importModule({ kind: "package", specifier: "broken" })),
      failure,
    );
    assertEquals(calls, 1);
  });

  it("rejects missing options and invalid table entries before any import", async () => {
    // A malformed inferred function name crashes Deno's coverage serializer.
    const preparedImport = async () => ({});
    const invalidOptions = [
      Object.create(options()),
      { ...options(), sources: null },
      { ...options(), packages: { react: undefined } },
      { ...options(), packages: { "": async () => ({}) } },
      { ...options(), sources: { [Symbol("unexpected")]: async () => ({}) } },
      { ...options(), sources: { "\ud800": preparedImport } },
      { ...options(), binding: { ...binding(), artifactId: "" } },
    ];
    for (const input of invalidOptions) {
      await assertRejects(
        () => createPreparedRenderModuleLoader(input as PreparedRenderModuleLoaderOptions),
        VeryfrontError,
      );
    }
  });

  it("rejects a prepared callback that returns no namespace", async () => {
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      packages: { empty: async () => null as unknown as Record<string, unknown> },
    });
    const error = await assertRejects(
      () => loader.importModule({ kind: "package", specifier: "empty" }),
      VeryfrontError,
    );
    assert(error instanceof VeryfrontError);
    assertEquals(error.slug, IMPORT_RESOLUTION_ERROR.slug);
  });

  it("refuses further prepared imports once the capability is revoked", async () => {
    let imports = 0;
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      sources: {
        "app/page.tsx": async () => {
          imports++;
          return { default: "prepared page" };
        },
      },
    });
    const reference = { kind: "source", path: join(projectDir, "app/page.tsx") } as const;
    await loader.importModule(reference);
    assertEquals(imports, 1);
    // No import is running, so revocation settles without waiting for one.
    await loader.revoke();
    const error = await assertRejects(() => loader.importModule(reference), VeryfrontError);
    assert(error instanceof VeryfrontError);
    assertEquals(error.slug, MODULE_NOT_FOUND.slug);
    // Repeated revocation stays safe and keeps refusing, without a second callback.
    await loader.revoke();
    await assertRejects(() => loader.importModule(reference), VeryfrontError);
    assertEquals(imports, 1);
    assertEquals(loader.identity, await resolveRenderGenerationIdentity(binding()));
  });

  it("settles revocation only after a running prepared import finishes", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const module = { value: "slow" };
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      packages: {
        slow: async () => {
          started.resolve();
          await release.promise;
          order.push("import");
          return module;
        },
      },
    });
    const reference = { kind: "package", specifier: "slow" } as const;
    const pending = loader.importModule(reference);
    await started.promise;
    const quiesced = loader.revoke().then(() => {
      order.push("revoked");
    });
    // An import nested inside the running one fails closed instead of loading more graph.
    const nested = await assertRejects(() => loader.importModule(reference), VeryfrontError);
    assert(nested instanceof VeryfrontError);
    assertEquals(nested.slug, MODULE_NOT_FOUND.slug);
    release.resolve();
    await quiesced;
    assertStrictEquals(await pending, module);
    assertEquals(order, ["import", "revoked"]);
  });

  it("settles revocation after a running prepared import fails", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const failure = new Error("Synthetic import failure");
    const order: string[] = [];
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      packages: {
        broken: async () => {
          started.resolve();
          await release.promise;
          order.push("import");
          throw failure;
        },
      },
    });
    const pending = loader.importModule({ kind: "package", specifier: "broken" })
      .then(() => undefined, (error: unknown) => error);
    await started.promise;
    const quiesced = loader.revoke().then(() => {
      order.push("revoked");
    });
    release.resolve();
    await quiesced;
    assertStrictEquals(await pending, failure);
    assertEquals(order, ["import", "revoked"]);
  });

  it("bounds revocation and keeps refusing imports after the bound expires", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const module = { value: "stalled" };
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      packages: {
        stalled: async () => {
          started.resolve();
          await release.promise;
          return module;
        },
      },
    });
    const reference = { kind: "package", specifier: "stalled" } as const;
    const pending = loader.importModule(reference);
    await started.promise;
    const expired = await assertRejects(
      () => revokePreparedRenderImports(loader, 1),
      VeryfrontError,
    );
    assert(expired instanceof VeryfrontError);
    assertEquals(expired.slug, TIMEOUT_ERROR.slug);
    // An expired bound reports the stall; it does not reopen the capability.
    const refused = await assertRejects(() => loader.importModule(reference), VeryfrontError);
    assert(refused instanceof VeryfrontError);
    assertEquals(refused.slug, MODULE_NOT_FOUND.slug);
    // The capability is not abandoned: a retried shutdown settles once the
    // import does, so the owner still releases its artifacts.
    release.resolve();
    assertStrictEquals(await pending, module);
    await revokePreparedRenderImports(loader, 1_000);
  });

  it("shares one revocation observer across timeouts and concurrent waits", async () => {
    let observers = 0;
    // Await observes a Promise subclass through its then method.
    class Quiescence extends Promise<void> {
      override then<T = void, E = never>(
        fulfilled?: ((value: void) => T | PromiseLike<T>) | null,
        rejected?: ((reason: unknown) => E | PromiseLike<E>) | null,
      ): Promise<T | E> {
        observers++;
        return super.then(fulfilled, rejected);
      }
    }
    const release = Promise.withResolvers<void>();
    const quiesced = new Quiescence((resolve) => resolve(release.promise));
    const loader = { revoke: () => quiesced };
    for (let attempt = 0; attempt < 3; attempt++) {
      const error = await assertRejects(
        () => revokePreparedRenderImports(loader, 1),
        VeryfrontError,
      );
      assert(error instanceof VeryfrontError);
      assertEquals(error.slug, TIMEOUT_ERROR.slug);
    }
    const first = revokePreparedRenderImports(loader, 1_000);
    const second = revokePreparedRenderImports(loader, 1_000);
    await assertRejects(() => revokePreparedRenderImports(loader, 1), VeryfrontError);
    release.resolve();
    await Promise.all([first, second]);
    assertEquals(observers, 1);
  });

  it("settles a bounded revocation without waiting when no prepared import is running", async () => {
    const loader = await createPreparedRenderModuleLoader({
      ...options(),
      packages: { ready: async () => ({ value: "ready" }) },
    });
    const reference = { kind: "package", specifier: "ready" } as const;
    await loader.importModule(reference);
    // A zero bound accepts an already quiesced capability and nothing else.
    await revokePreparedRenderImports(loader, 0);
    const refused = await assertRejects(() => loader.importModule(reference), VeryfrontError);
    assert(refused instanceof VeryfrontError);
    assertEquals(refused.slug, MODULE_NOT_FOUND.slug);
  });

  it("keeps a failed revocation actionable for the owner", async () => {
    const failure = new Error("Synthetic revocation failure");
    assertStrictEquals(
      await revokePreparedRenderImports({ revoke: () => Promise.reject(failure) }, 1_000)
        .then(() => undefined, (error: unknown) => error),
      failure,
    );
    // A capability outside the framework can reject with a reason that only
    // looks like an error, and such a reason says nothing an owner can act on.
    const shaped = { name: "Error", message: "stalled" } as unknown as Error;
    const error = await assertRejects(
      () => revokePreparedRenderImports({ revoke: () => Promise.reject(shaped) }, 1_000),
      VeryfrontError,
    );
    assert(error instanceof VeryfrontError);
    assertEquals(error.slug, TIMEOUT_ERROR.slug);
  });

  it("refuses a revocation bound outside the supported timer range", async () => {
    const loader = await createPreparedRenderModuleLoader(options());
    let revocations = 0;
    const capability = {
      revoke: () => {
        revocations++;
        return loader.revoke();
      },
    };
    for (const bound of [-1, Number.NaN, Number.POSITIVE_INFINITY, MAX_TIMER_DELAY_MS + 1]) {
      assertThrows(() => revokePreparedRenderImports(capability, bound), RangeError);
    }
    // A refused bound revokes nothing, so the caller can correct it and retry.
    assertEquals(revocations, 0);
  });

  it("uses replica-local roots with the same logical binding and separate imported modules", async () => {
    const firstModule = { value: "page" };
    const secondModule = { value: "page" };
    const first = await createPreparedRenderModuleLoader({
      ...options(),
      sources: { page: async () => firstModule },
    });
    const otherRoot = resolve("/other-replica");
    const second = await createPreparedRenderModuleLoader({
      ...options(),
      projectDir: otherRoot,
      sources: { page: async () => secondModule },
    });
    assertEquals(first.identity, second.identity);
    assertStrictEquals(
      await first.importModule({ kind: "source", path: join(projectDir, "page") }),
      firstModule,
    );
    assertStrictEquals(
      await second.importModule({ kind: "source", path: join(otherRoot, "page") }),
      secondModule,
    );
    await assertRejects(
      () => second.importModule({ kind: "source", path: join(projectDir, "page") }),
      VeryfrontError,
    );
  });
});
