/**
 * JSON requests between the server and the workflow handler of a project worker.
 *
 * The worker evaluates the workflow's module, describes it and calls its functions. The server
 * keeps the run: its state, waits, approvals, agents and credential.
 *
 * @module workflow/isolation/worker-workflow-protocol
 */
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";

export const getWorkerWorkflowWorkInputSchema = defineSchema((v) => {
  const exportName = () => v.string().min(1).max(1024);
  return v.discriminatedUnion("op", [
    /** List the workflows of the module. */
    v.object({ op: v.literal("describe-module") }).strict(),
    /** Describe one workflow, in the environment its run uses. */
    v.object({ op: v.literal("describe"), exportName: exportName() }).strict(),
    /** Call one function of a described workflow. The invoker checks the request. */
    v.object({
      op: v.literal("call"),
      exportName: exportName(),
      request: v.unknown(),
    }).strict(),
  ]);
});
export type WorkerWorkflowWorkInput = InferSchema<
  ReturnType<typeof getWorkerWorkflowWorkInputSchema>
>;

/** The exports of a module that hold a workflow. */
export const getWorkerWorkflowModuleDescriptionSchema = defineSchema((v) =>
  v.object({
    workflows: v.array(
      v.union([
        v.object({
          exportName: v.string().min(1).max(1024),
          id: v.string().min(1).max(1024),
        }).strict(),
        /** Why the export is not a valid workflow definition. */
        v.object({ exportName: v.string().min(1).max(1024), problem: v.string() }).strict(),
      ]),
    ).max(4096),
  }).strict()
);
export type WorkerWorkflowModuleDescription = InferSchema<
  ReturnType<typeof getWorkerWorkflowModuleDescriptionSchema>
>;
