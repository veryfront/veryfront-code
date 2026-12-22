/**
 * Dev tool approval handler
 *
 * The local chat's Approve and Deny buttons post here while `veryfront dev` runs. The decision settles
 * the gated call waiting under that id in this process ({@link answerDevApproval}).
 *
 * Endpoint: POST /_veryfront/dev/tool-approvals/:id with `{ "decision": "approve" | "deny" }`
 */

import { BaseHandler } from "../response/base.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import {
  isRequestBodyTooLargeError,
  readBodyWithLimit,
  ResponseBuilder,
} from "#veryfront/security/index.ts";
import { HTTP_OK, PRIORITY_HIGH_DEV } from "#veryfront/utils/constants/index.ts";
import {
  createLocalControlAccessDeniedResponse,
  isTrustedLocalControlRequest,
} from "#veryfront/security/http/local-control-request.ts";
import {
  answerDevApproval,
  DEV_TOOL_APPROVAL_PATH_PREFIX,
  isDevApprovalGateInstalled,
} from "#veryfront/tool/approval-dev-gate.ts";

const MAX_BODY_BYTES = 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DevToolApprovalHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "DevToolApprovalHandler",
    priority: PRIORITY_HIGH_DEV as HandlerPriority,
    patterns: [{ pattern: DEV_TOOL_APPROVAL_PATH_PREFIX, prefix: true, method: "POST" }],
    enabled: (ctx) => !!ctx.isLocalProject,
  };

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx) || !ctx.isLocalProject || req.method !== "POST") {
      return this.continue();
    }
    const id = new URL(req.url).pathname.slice(DEV_TOOL_APPROVAL_PATH_PREFIX.length);
    if (!ID.test(id)) return this.continue();
    if (!isTrustedLocalControlRequest(req)) {
      return this.respond(
        createLocalControlAccessDeniedResponse(req, "Dev tool approval request rejected"),
      );
    }
    const reply = (body: Record<string, unknown>, status: number) =>
      this.respond(
        ResponseBuilder.json(body, req, { corsConfig: ctx.securityConfig?.cors, status }),
      );
    if (!isDevApprovalGateInstalled()) {
      return reply({ error: "Tool approvals are not available in this server" }, 404);
    }

    let decision: unknown;
    try {
      decision = JSON.parse(await readBodyWithLimit(req, MAX_BODY_BYTES))?.decision;
    } catch (error) {
      if (isRequestBodyTooLargeError(error)) return reply({ error: "Payload too large" }, 413);
      return reply({ error: 'Send JSON: { "decision": "approve" | "deny" }' }, 400);
    }
    if (decision !== "approve" && decision !== "deny") {
      return reply({ error: 'decision must be "approve" or "deny"' }, 400);
    }
    if (!answerDevApproval(id, decision)) {
      return reply({ error: "No tool call is waiting for this approval" }, 404);
    }
    return reply({ ok: true, decision }, HTTP_OK);
  }
}
