import { defineSchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";

/**
 * The API's signed account-agent publication binding for one dispatch.
 *
 * It is an operator-signed transport field read beside the invocation, never a
 * forwarded property, and it stays in broker private authority. The
 * `publicationAccessKey` is the API's opaque key for the exact audience grant
 * or role row the person was admitted through.
 */
export const getAccountAgentPublicationBindingSchema = defineSchema((v) =>
  v.object({
    version: v.literal(1),
    accountId: v.string().uuid(),
    publicationId: v.string().uuid(),
    publicationAccessKey: v.string().min(1).max(1024),
    executionProjectId: v.string().uuid(),
    sourceProjectId: v.string().uuid(),
    releaseId: v.string().min(1).max(128),
    agentId: v.string().min(1).max(200),
    requestedByUserId: v.string().uuid(),
  }).strict()
);
export type AccountAgentPublicationBinding = InferSchema<
  ReturnType<typeof getAccountAgentPublicationBindingSchema>
>;
