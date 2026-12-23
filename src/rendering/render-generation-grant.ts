import type { AuthProvider } from "#veryfront/extensions/auth/index.ts";
import { readOwnDataProperty } from "#veryfront/agent/runtime/data-property-descriptor.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  type RenderGenerationBinding,
  resolveRenderGenerationIdentity,
} from "./render-generation-binding.ts";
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
    return identity;
  } catch {
    throw new Error("Invalid render generation grant");
  }
}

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
  const identity = await verifyRenderGenerationGrant(input);
  request.signal.throwIfAborted();
  return await pool.render(request, identity, create);
}
