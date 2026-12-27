import {
  createInputRequestApprovalGate,
  type InputRequestApprovalGateOptions,
} from "./approval-input-request-gate.ts";

/** Answers the start of an approved call as the platform does, and leaves every other request to `fetch`. */
export function confirmingStarts(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const id = /\/input-requests\/([^/]+)\/start$/.exec(String(input))?.[1];
    if (id === undefined) return fetch(input, init);
    const { attempt_id } = JSON.parse(String(init?.body));
    return Promise.resolve(Response.json({ input_request_id: id, attempt_id }));
  };
}

/** A gate whose approved calls may always start, for tests about asking and deciding. */
export function createTestApprovalGate(options: InputRequestApprovalGateOptions) {
  return createInputRequestApprovalGate({
    ...options,
    ...(options.fetch ? { fetch: confirmingStarts(options.fetch) } : {}),
  });
}
