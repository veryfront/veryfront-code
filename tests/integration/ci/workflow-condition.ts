/** Results of a job's dependencies, as the status functions see them. */
export interface WorkflowStatus {
  success: boolean;
  failure: boolean;
  cancelled: boolean;
}

/** Every dependency succeeded and the run was not cancelled. */
export const SUCCEEDED_STATUS: WorkflowStatus = { success: true, failure: false, cancelled: false };

/** The status functions' view of a job whose dependencies finished with these results. */
export function statusOfNeeds(results: readonly string[]): WorkflowStatus {
  const failure = results.includes("failure");
  return {
    success: results.every((result) => result === "success"),
    failure,
    cancelled: false,
  };
}

/**
 * Evaluates the subset of GitHub Actions expression syntax the job conditions use:
 * `${{ }}`, `always()`, `success()`, `failure()`, `cancelled()`, `startsWith()`, `==`, `!=`,
 * `&&`, `||`, `!`, parentheses, quoted strings and context paths.
 */
export function evaluateWorkflowExpression(
  expression: string,
  context: Record<string, string>,
  status: WorkflowStatus = SUCCEEDED_STATUS,
): string | boolean {
  const body = expression.trim().replace(/^\$\{\{/, "").replace(/\}\}$/, "");
  const tokens = body.match(
    /'[^']*'|[=!]=|&&|\|\||[!(),]|(?:always|cancelled|success|failure)\(\)|[A-Za-z_][\w.[\]'-]*/g,
  ) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];
  const value = (token: string): string | boolean => {
    if (token === "always()") return true;
    if (token === "cancelled()") return status.cancelled;
    if (token === "success()") return status.success;
    if (token === "failure()") return status.failure;
    if (token.startsWith("'")) return token.slice(1, -1);
    if (!(token in context)) throw new Error(`no test value for ${token}`);
    return context[token]!;
  };
  const primary = (): string | boolean => {
    const token = next();
    if (token === undefined) throw new Error("unexpected end of condition");
    if (token === "!") return !truthy(primary());
    if (token === "(") {
      const inner = or();
      if (next() !== ")") throw new Error("unbalanced parentheses");
      return inner;
    }
    if (token === "startsWith") {
      if (next() !== "(") throw new Error("startsWith needs arguments");
      const subject = or();
      if (next() !== ",") throw new Error("startsWith needs two arguments");
      const prefix = or();
      if (next() !== ")") throw new Error("unbalanced parentheses");
      return String(subject).toLowerCase().startsWith(String(prefix).toLowerCase());
    }
    return value(token);
  };
  const comparison = (): string | boolean => {
    const left = primary();
    if (peek() === "==" || peek() === "!=") {
      const operator = next();
      const right = primary();
      return operator === "==" ? left === right : left !== right;
    }
    return left;
  };
  const truthy = (input: string | boolean) => input !== false && input !== "";
  const and = (): string | boolean => {
    let left = comparison();
    while (peek() === "&&") {
      next();
      const right = comparison();
      left = truthy(left) ? right : left;
    }
    return left;
  };
  const or = (): string | boolean => {
    let left = and();
    while (peek() === "||") {
      next();
      const right = and();
      left = truthy(left) ? left : right;
    }
    return left;
  };
  const result = or();
  if (index !== tokens.length) {
    throw new Error(`unparsed condition near ${peek()}`);
  }
  return result;
}

/** The truthiness GitHub applies to an `if:` expression. */
export function evaluateWorkflowCondition(
  condition: string,
  context: Record<string, string>,
  status: WorkflowStatus = SUCCEEDED_STATUS,
): boolean {
  const result = evaluateWorkflowExpression(condition, context, status);
  return result !== false && result !== "";
}

/**
 * Whether a job with this `if:` starts. A missing condition is `success()`, and a
 * condition without a status function is implicitly `success() && (condition)`.
 */
export function workflowJobStarts(
  condition: string | undefined,
  context: Record<string, string>,
  status: WorkflowStatus,
): boolean {
  if (condition === undefined) return status.success;
  const hasStatusFunction = /\b(?:always|success|failure|cancelled)\(\)/.test(condition);
  if (!hasStatusFunction && !status.success) return false;
  return evaluateWorkflowCondition(condition, context, status);
}
