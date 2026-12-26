import type { AuthProvider } from "#veryfront/extensions/auth/index.ts";
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { MAX_TIMER_DELAY_MS } from "#veryfront/utils/timer.ts";
import { rendererLogger as logger } from "#veryfront/utils";
import { TimeoutError } from "./utils/stream-utils.ts";
import { waitForSharedPromise } from "#veryfront/utils/singleflight.ts";
import {
  type RenderGenerationBinding,
  resolveRenderGenerationIdentity,
} from "./render-generation-binding.ts";
import type {
  PreparedRenderArtifacts,
  RenderArtifacts,
} from "#veryfront/transforms/esm/render-artifacts.ts";
import type { WorkerGenerationIdentity } from "#veryfront/security/sandbox/worker-generation.ts";
import { RenderGeneration, type RenderGenerationExecutor } from "./render-generation.ts";
import type { RenderGenerationFactory, RenderGenerationPool } from "./render-generation-pool.ts";

const getGrantSchema = defineSchema((z) =>
  z.object({
    projectId: z.string().uuid(),
    environmentId: z.string().uuid(),
    scopeId: z.string().regex(/^[0-9a-f]{64}$/),
    generationId: z.string().regex(/^[0-9a-f]{64}$/),
    tokenUse: z.literal("render_generation_grant"),
    aud: z.literal("veryfront-renderer"),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  }).strict()
);

interface GrantInput {
  token: string;
  binding: RenderGenerationBinding;
  /** API issuer key configured by the trusted supervisor, never by a request. */
  publicKey: string;
  /** Trusted host provider, installed before project code can execute. */
  auth: Pick<AuthProvider, "verifyWithPublicKey" | "decode">;
}

/**
 * Consume the API grant for one host-captured prepared generation.
 * Returns only the existing pool identity; credentials never enter the executor.
 * This belongs in a trusted supervisor outside project execution. It does not
 * capture source contents, launch a sandbox, or authenticate the supervisor to the API.
 */
export async function verifyRenderGenerationGrant(input: GrantInput) {
  return (await authorizeRenderGeneration(input)).identity;
}

async function authorizeRenderGeneration(input: GrantInput) {
  try {
    const { token, binding, publicKey, auth } = input;
    if (typeof token !== "string" || token.length === 0 || token.length > 16_384 || !publicKey) {
      throw new Error();
    }
    // Capture the scope and start the canonical synchronous input snapshot before awaiting.
    const projectId = readOwnDataProperty(binding, "projectId", "Render binding");
    const environmentId = readOwnDataProperty(binding, "environmentId", "Render binding");
    const identity = await resolveRenderGenerationIdentity(binding);
    const claims = getGrantSchema().parse(
      await auth.verifyWithPublicKey(token, publicKey, {
        algorithms: ["RS256"],
        audience: "veryfront-renderer",
      }),
    );
    const now = Math.floor(Date.now() / 1000);
    if (
      auth.decode(token)?.typ !== "vf-render-generation+jwt" ||
      claims.iat > now || claims.exp <= now || claims.exp <= claims.iat ||
      claims.exp - claims.iat > 300 ||
      claims.projectId !== projectId || claims.environmentId !== environmentId ||
      claims.scopeId !== identity.scopeId || claims.generationId !== identity.generationId
    ) throw new Error();
    return { identity, expiresAt: claims.exp };
  } catch {
    throw new Error("Invalid render generation grant");
  }
}

/** Expiry, in milliseconds, of each authorization check this module issued. */
const grantExpiry = new WeakMap<() => void, number>();

/** Verify authority before the existing pool can reserve or construct an owner. */
export async function renderWithGenerationGrant(
  input: GrantInput & {
    request: Request;
    pool: RenderGenerationPool;
    create: RenderGenerationFactory;
  },
): Promise<Response> {
  const { request, pool, create } = input;
  request.signal.throwIfAborted();
  const { identity, expiresAt } = await authorizeRenderGeneration(input);
  request.signal.throwIfAborted();
  const assertAuthorized = () => {
    if (Date.now() >= expiresAt * 1000) throw new Error("Invalid render generation grant");
  };
  grantExpiry.set(assertAuthorized, expiresAt * 1000);
  try {
    return await pool.render(request, identity, create, assertAuthorized);
  } catch (error) {
    if (!(error instanceof StartupFailure)) throw error;
    // Wait outside the pool so this request cannot block the owner's drain.
    await waitWithinGrant(error.retirement, request, expiresAt * 1000);
    throw error.cause;
  }
}

/**
 * Wait for shared work, but detach this request when it disconnects or its
 * grant expires. The shared work keeps running for other authorized waiters.
 */
async function waitWithinGrant<T>(shared: Promise<T>, request: Request, expiresAt: number) {
  const expiry = new AbortController();
  const timer = setTimeout(
    () => expiry.abort(new Error("Invalid render generation grant")),
    Math.max(0, expiresAt - Date.now()),
  );
  try {
    const signal = AbortSignal.any([request.signal, expiry.signal]);
    const value = await waitForSharedPromise(shared, signal);
    signal.throwIfAborted();
    return value;
  } finally {
    clearTimeout(timer);
  }
}

interface PreparedExecutor extends RenderGenerationExecutor {
  /**
   * Launch once and resolve on readiness. A rejection retires this owner.
   * Finish all startup here: render runs after the last grant check and must
   * not wait for a launch. Report process exit independently of start and stop.
   * The returned promise covers retirement, so neither method may wait for it.
   */
  start(onExit: () => Promise<void>): Promise<void>;
}

interface PreparedDispatch {
  maxConcurrentRenders: number;
  drainTimeoutMs: number;
  /** Shared executor launch budget, independent of individual grants. */
  launchTimeoutMs: number;
  /** Construct a fresh, unpublished owner synchronously, without starting I/O. */
  createArtifacts(): Pick<RenderArtifacts, "prepare" | "release">;
  /** Return a lazy executor. Its stop must cover pending launch and confirm exit. */
  createExecutor(
    publication: PreparedRenderArtifacts,
    identity: Readonly<WorkerGenerationIdentity>,
  ): PreparedExecutor;
}

class StartupFailure extends Error {
  readonly retirement: Promise<void>;

  constructor(cause: unknown, retirement: Promise<void>) {
    super("Could not start prepared render generation", { cause });
    this.retirement = retirement;
  }
}

function preparedOwner(
  dispatch: PreparedDispatch,
  pool: RenderGenerationPool,
  identity: Readonly<WorkerGenerationIdentity>,
  artifactId: string,
): RenderGeneration {
  const { launchTimeoutMs } = dispatch;
  if (
    !Number.isInteger(launchTimeoutMs) || launchTimeoutMs < 1 ||
    launchTimeoutMs > MAX_TIMER_DELAY_MS
  ) {
    throw new RangeError("Prepared executor launch timeout is outside the supported range");
  }
  const launch = new AbortController();
  const artifacts = dispatch.createArtifacts();
  const createExecutor = dispatch.createExecutor.bind(dispatch);
  let published: Promise<PreparedExecutor> | undefined;
  let readiness: Promise<void> | undefined;
  let stopped = false;
  let exited = false;
  let released = false;
  let stopping = false;
  let exitRetirement: Promise<void> | undefined;
  const onExit = () => {
    exited = true;
    // The pool shares in-flight retirement and retries failed cleanup. Only
    // after release can this identity belong to a replacement.
    if (released) return Promise.resolve();
    if (exitRetirement) return exitRetirement;
    const retirement = pool.retire(identity);
    if (!stopping) return retirement;
    // An exit arriving during stop joins that attempt. If it fails, consume
    // this exit once more after the pool clears its failed retirement.
    exitRetirement = retirement.catch(() => {
      if (!released) return pool.retire(identity);
    }).finally(() => {
      exitRetirement = undefined;
    });
    return exitRetirement;
  };
  const startupFailure = (cause: unknown) => {
    // Retire immediately. Awaiting here would deadlock with the request drain.
    const retirement = pool.retire(identity).catch((error) => {
      throw new AggregateError([cause, error], "Prepared render startup and cleanup failed", {
        cause,
      });
    });
    // Report once even when all waiters have left. Never log executor errors.
    void retirement.catch(() => logger.error("Failed to retire prepared render generation"));
    return new StartupFailure(cause, retirement);
  };
  const publish = async () => {
    try {
      const publication = await artifacts.prepare();
      if (stopped) throw new Error("Render generation stopped during publication");
      if (publication.id !== artifactId) throw new Error("Render artifact identity mismatch");
      return createExecutor(publication, identity);
    } catch (error) {
      throw startupFailure(error);
    }
  };
  const start = async (executor: PreparedExecutor) => {
    const deadline = performance.now() + launchTimeoutMs;
    const timeout = () => {
      logger.error("Prepared executor launch timed out", { launchTimeoutMs });
      return new TimeoutError("Prepared executor launch", launchTimeoutMs);
    };
    const timer = setTimeout(() => launch.abort(timeout()), launchTimeoutMs);
    try {
      await waitForSharedPromise(executor.start(onExit), launch.signal);
      // Synchronous work can delay the timer past readiness.
      if (performance.now() >= deadline) throw timeout();
    } catch (error) {
      // A late launch failure must not retire a replacement with the same identity.
      if (stopped) throw error;
      throw startupFailure(error);
    } finally {
      clearTimeout(timer);
    }
  };
  return new RenderGeneration({
    maxConcurrentRenders: dispatch.maxConcurrentRenders,
    drainTimeoutMs: dispatch.drainTimeoutMs,
    executor: {
      async render(request, assertAuthorized) {
        const expiresAt = assertAuthorized && grantExpiry.get(assertAuthorized);
        if (!assertAuthorized || !expiresAt) throw new Error("Invalid render generation grant");
        published ??= publish();
        const executor = await waitWithinGrant(published, request, expiresAt);
        if (stopped) throw new Error("Render generation stopped before launch");
        // Startup is shared, but each waiter brings its own grant lifetime.
        assertAuthorized();
        readiness ??= start(executor);
        await waitWithinGrant(readiness, request, expiresAt);
        if (stopped || exited) throw new Error("Render generation stopped before dispatch");
        assertAuthorized();
        return await executor.render(request);
      },
      async stop() {
        stopped = true;
        launch.abort(new Error("Render generation shutdown interrupted launch"));
        // Stop must be able to interrupt a launch still waiting for readiness.
        const executor = await published?.catch(() => undefined);
        stopping = true;
        try {
          await executor?.stop();
        } finally {
          stopping = false;
        }
      },
    },
    async releaseArtifacts() {
      await artifacts.release();
      released = true;
    },
  });
}

/**
 * Trusted supervisor only. Use a pool dedicated to this path and pass only
 * application requests safe for project execution. The host owns isolation,
 * immutable source capture and the executor transport.
 */
export async function renderPreparedGenerationWithGrant(
  input: GrantInput & { request: Request; pool: RenderGenerationPool; dispatch: PreparedDispatch },
): Promise<Response> {
  const { request, pool, binding, token, publicKey, auth, dispatch } = input;
  const artifactId = readOwnDataProperty(binding, "artifactId", "Render binding");
  if (typeof artifactId !== "string") throw new Error("Invalid render generation grant");
  return await renderWithGenerationGrant({
    request,
    pool,
    binding,
    token,
    publicKey,
    auth,
    create: (identity) => preparedOwner(dispatch, pool, identity, artifactId),
  });
}
