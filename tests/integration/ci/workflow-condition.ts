/**
 * Evaluates the subset of GitHub Actions expression syntax the release job conditions use:
 * `${{ }}`, `!cancelled()`, `success()`, `==`, `!=`, `&&`, `||`, `!`, parentheses, quoted strings and context paths.
 */
export function evaluateWorkflowExpression(
  expression: string,
  context: Record<string, string>,
): string | boolean {
  const body = expression.trim().replace(/^\$\{\{/, "").replace(/\}\}$/, "");
  const tokens = body.match(
    /'[^']*'|==|!=|&&|\|\||!|\(|\)|cancelled\(\)|success\(\)|[A-Za-z_][\w.\-\[\]']*/g,
  ) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];
  const value = (token: string): string | boolean => {
    if (token === "cancelled()") return false;
    if (token === "success()") return true;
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
): boolean {
  const result = evaluateWorkflowExpression(condition, context);
  return result !== false && result !== "";
}
