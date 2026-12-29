import { defineSchema } from "#veryfront/schemas/index.ts";

/** Native API dispatch metadata stays private to the authenticated host. */
export const getDetachedExecutionSchema = defineSchema((v) =>
  v.object({
    receipt: v.object({
      type: v.literal("AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED"),
      version: v.literal(2),
      state: v.literal("intent_recorded"),
      runId: v.string().min(1),
      projectId: v.string().uuid(),
      leaseOwner: v.string().regex(
        /^agent-run-detached:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      dispatchAttemptId: v.string().uuid(),
      transportRecoveryAttempt: v.number().int().nonnegative(),
      resumesDispatchAttemptId: v.string().uuid().optional(),
      requestHash: v.string().regex(/^[A-Za-z0-9_-]{43}$/),
      leaseExpiresAt: v.string().datetime(),
    }).strict(),
    renewalToken: v.string().min(1).max(16384),
    completionToken: v.string().min(1).max(16384),
    expiresAtSeconds: v.number().int().positive(),
    latestExternalEventSequence: v.number().int().nonnegative(),
    hasPriorAcceptedExecution: v.boolean(),
  }).strict()
);
