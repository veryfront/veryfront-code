/** Keep the live capability outside chat history, persistence callbacks and subsequent turns. */
const tokens = new WeakMap<Record<string, unknown>, string>();
export const formLifecyclePart = "data-veryfront.input_request.lifecycle";
export const formAnswerHeader = "x-agent-form-answer";

export function captureFormAnswer(data: unknown): unknown {
  if (!data || typeof data !== "object" || !("inputRequest" in data)) return data;
  const request = data.inputRequest;
  if (!request || typeof request !== "object" || !("answerToken" in request)) return data;
  const { answerToken, ...clean } = request;
  if (
    "action" in data && data.action === "created" && typeof answerToken === "string" &&
    answerToken.length > 0 && answerToken.length <= 8192
  ) {
    tokens.set(clean, answerToken);
  }
  return { ...data, inputRequest: clean };
}

export function liveAnswerToken(request: Record<string, unknown>) {
  return tokens.get(request);
}
