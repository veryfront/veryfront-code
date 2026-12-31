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
    // Disconnect the caller even if the transport ignores abort before headers.
    // The pool still owns the render and cancels any late body via request.signal.
    const render = pool.render(request, identity, create, assertAuthorized);
    return await waitForSharedPromise(render, request.signal);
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
  /** Shared artifact preparation budget, independent of executor launch. */
  publicationTimeoutMs: number;
  /** Shared executor launch budget, independent of individual grants. */
  launchTimeoutMs: number;
  /** Create a fresh owner without I/O. Its release must quiesce pending writes. */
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
  const { publicationTimeoutMs, launchTimeoutMs } = dispatch;
  for (
    const [label, ms] of [
      ["Render artifact publication", publicationTimeoutMs],
      ["Prepared executor launch", launchTimeoutMs],
    ] as const
  ) {
    if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMER_DELAY_MS) {
      throw new RangeError(`${label} timeout is outside the supported range`);
    }
  }
  const startup = new AbortController();
  const exit = new AbortController();
  const bodyExit = new AbortController();
  const artifacts = dispatch.createArtifacts();
  const createExecutor = dispatch.createExecutor.bind(dispatch);
  let published: Promise<PreparedExecutor> | undefined;
  let readiness: Promise<void> | undefined;
  let stopped = false;
  let released = false;
  const interruptResponses = () => {
    exit.abort(new Error("Prepared executor exited before response headers"));
    bodyExit.abort(new Error("Prepared executor exited during response body"));
  };
  const onExit = () => {
    interruptResponses();
    startup.abort(new Error("Prepared executor exited before readiness"));
    // After release this identity can belong to a replacement.
    return released ? Promise.resolve() : pool.retire(identity, "executor-exit");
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
  const beginPhase = (phase: "publication" | "launch") => {
    const publishing = phase === "publication";
    const label = publishing ? "Render artifact publication" : "Prepared executor launch";
    const timeoutMs = publishing ? publicationTimeoutMs : launchTimeoutMs;
    const deadline = performance.now() + timeoutMs;
    const timeout = () => {
      logger.error(
        `${label} timed out`,
        publishing ? { publicationTimeoutMs } : { launchTimeoutMs },
      );
      startup.abort(new TimeoutError(label, timeoutMs));
    };
    const timer = setTimeout(timeout, timeoutMs);
    return {
      timer,
      check() {
        // Synchronous work can delay the timer past the deadline.
        if (!startup.signal.aborted && performance.now() >= deadline) timeout();
        startup.signal.throwIfAborted();
      },
    };
  };
  const publish = async () => {
    const phase = beginPhase("publication");
    try {
      const publication = await waitForSharedPromise(artifacts.prepare(), startup.signal);
      phase.check();
      if (publication.id !== artifactId) throw new Error("Render artifact identity mismatch");
      return createExecutor(publication, identity);
    } catch (error) {
      if (stopped) throw error;
      throw startupFailure(error);
    } finally {
      clearTimeout(phase.timer);
    }
  };
  const start = async (executor: PreparedExecutor) => {
    const phase = beginPhase("launch");
    try {
      await waitForSharedPromise(executor.start(onExit), startup.signal);
      phase.check();
    } catch (error) {
      // A late launch failure must not retire a replacement with the same identity.
      if (stopped) throw error;
      throw startupFailure(error);
    } finally {
      clearTimeout(phase.timer);
    }
  };
  return new RenderGeneration({
    executorExit: bodyExit.signal,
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
        if (stopped || exit.signal.aborted) {
          throw new Error("Render generation stopped before dispatch");
        }
        assertAuthorized();
        const headers = executor.render(request);
        try {
          return await waitForSharedPromise(headers, exit.signal);
        } catch (error) {
          // The transport can deliver a response after its only consumer detached.
          if (exit.signal.aborted) void headers.then((res) => res.body?.cancel()).catch(() => {});
          throw error;
        }
      },
      async stop() {
        stopped = true;
        startup.abort(new Error("Render generation shutdown interrupted launch"));
        // Stop must be able to interrupt a launch still waiting for readiness.
        const executor = await published?.catch(() => undefined);
        await executor?.stop();
        // Confirmed shutdown can precede the supervisor's exit notification.
        interruptResponses();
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
