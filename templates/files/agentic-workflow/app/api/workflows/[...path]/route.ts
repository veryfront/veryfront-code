import { createWorkflowHandler } from "veryfront/workflow";
import { workflows } from "../../../../lib/workflows.ts";

// Serves every route the workflow hooks call: start, list, read, and approve.
export const { GET, POST } = createWorkflowHandler(workflows, {
  // Every request acts as one anonymous local user, so runs record no starter and
  // you can approve your own runs while you try the template. Before deploying,
  // return the signed-in user's id from your session, and null to deny the
  // request: then whoever starts a run can no longer approve it.
  authorize: () => "",
});
