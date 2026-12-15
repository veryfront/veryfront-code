/**
 * A tool failure that a retry cannot fix.
 *
 * A tool throws this when the same call would fail the same way again, for
 * example when its backend answers with a response that breaks the tool's
 * contract. The agent runtime stops calling that tool for the rest of the run
 * and tells the model to report the failure instead of retrying it.
 *
 * Classification is by identity, never by message text: only an instance
 * created by this constructor counts.
 */
const permanentToolErrors = new WeakSet<object>();
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const apply = Reflect.apply;

export class PermanentToolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PermanentToolError";
    apply(weakSetAdd, permanentToolErrors, [this]);
  }
}

/** Whether `error` is a tool failure that a retry cannot fix. */
export function isPermanentToolError(error: unknown): error is PermanentToolError {
  return typeof error === "object" && error !== null &&
    apply(weakSetHas, permanentToolErrors, [error]) === true;
}
