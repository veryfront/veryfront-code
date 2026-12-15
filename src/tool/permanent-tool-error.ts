/**
 * A tool failure that a retry cannot fix, with any arguments.
 *
 * Throwing this disables the tool for the rest of the agent run: the runtime
 * refuses every later call to it, whatever the arguments, including calls
 * through child agents, and tells the model to report the failure. Throw it
 * only when the tool cannot give a trustworthy answer to other inputs either,
 * for example when its backend answers in a format the tool does not accept
 * (a version skew between the tool and its backend). A failure that another
 * input may avoid, such as invalid model input, must stay a plain error.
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
