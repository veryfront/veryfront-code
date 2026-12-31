/**
 * Find out whether an agent's code sets `security`, without evaluating it.
 *
 * - `readable`: `security` is a literal, so its value can be seen in the code.
 * - `unreadable`: `security` is set to something else, such as a constant.
 * - `unknown`: `security` is not visible, but another object can supply it.
 * - `absent`: the agent does not set `security`.
 *
 * @module agent/hosted/agent-source-security
 */
export type AgentSourceSecurity = "readable" | "unreadable" | "unknown" | "absent";

const KEY = String.raw`(?:security|\[\s?security\s?\])`;
const SETS_SECURITY = new RegExp(String.raw`^(?:(?:get|async) )?${KEY} ?(?:[:(]|$)`);
const MENTIONS_SECURITY = new RegExp(
  String.raw`(?<![\w.])${KEY} ?(?:[:,}]|=(?!=))|\.security ?=(?!=)`,
);

/** Drop comments, empty strings and collapse whitespace. Keep a quoted `security` key. */
function simplifySource(source: string): string {
  let code = "";
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === "/" && (source[index + 1] === "/" || source[index + 1] === "*")) {
      const line = source[index + 1] === "/";
      const end = source.indexOf(line ? "\n" : "*/", index + 2);
      if (end < 0) break;
      index = line ? end : end + 1;
      if (!code.endsWith(" ")) code += " ";
    } else if (char === '"' || char === "'" || char === "`") {
      const start = index + 1;
      for (index = start; index < source.length && source[index] !== char; index++) {
        if (source[index] === "\\") index++;
        else if (source[index] === "\n" && char !== "`") break;
      }
      code += source.slice(start, index) === "security" ? "security" : '""';
    } else if (/\s/.test(char)) {
      if (!code.endsWith(" ")) code += " ";
    } else {
      code += char;
    }
  }
  return code;
}

/** Split an object literal that opens at `start` into its own properties. */
function readProperties(code: string, start: number): string[] {
  const properties: string[] = [];
  let depth = 0;
  let from = start + 1;
  for (let index = start; index < code.length; index++) {
    const char = code[index]!;
    if (char === "{" || char === "[" || char === "(") depth++;
    else if (char === "}" || char === "]" || char === ")") depth--;
    if (depth === 0 || (depth === 1 && char === ",")) {
      properties.push(code.slice(from, index).trim());
      from = index + 1;
      if (depth === 0) break;
    }
  }
  return properties;
}

function isLiteral(value: string): boolean {
  const rest = value.replace(/\b\w+ ?:/g, "").replace(/\b(?:true|false|null|undefined|\d+)\b/g, "")
    .replace(/ as const\b/g, "");
  return !/[^\s{}[\],".-]/.test(rest);
}

export function readAgentSourceSecurity(source: string): AgentSourceSecurity {
  const code = simplifySource(source);
  let result: AgentSourceSecurity = "absent";
  let calls = 0;
  for (const call of code.matchAll(/(?<![\w.])agent ?(?:<[^()]{0,200}>)? ?\( ?/g)) {
    calls++;
    const start = call.index + call[0].length;
    if (code[start] !== "{") {
      result = "unknown";
      continue;
    }
    for (const property of readProperties(code, start)) {
      if (SETS_SECURITY.test(property)) {
        const colon = property.indexOf(":");
        if (colon < 0 || property.includes("(") || !isLiteral(property.slice(colon + 1))) {
          return "unreadable";
        }
        if (result === "absent") result = "readable";
      } else if (property.startsWith("...") || property.startsWith("[")) {
        result = "unknown";
      }
    }
  }
  if (calls > 0 && result !== "unknown") return result;
  // The configuration is built elsewhere, so look for the setting in all of the code.
  return MENTIONS_SECURITY.test(code) ? "unreadable" : "unknown";
}
