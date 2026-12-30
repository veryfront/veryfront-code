import fc from "npm:fast-check@4.11.1";
import { normalize } from "#std/path/posix";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isWithinDirectory, joinPaths, resolvePathSegments } from "./normalization.ts";

// Segments an attacker controls in a requested path, including traversal and
// separator tricks.
const segment = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("a", "b", "app", "pages", "x.ts", "..a", "a..", "...") },
  { weight: 3, arbitrary: fc.constantFrom("..", ".", "") },
  { weight: 1, arbitrary: fc.stringMatching(/^[a-z.]{1,3}$/) },
);
const separator = fc.constantFrom("/", "\\", "//", "/\\");

const relativePath = fc.array(fc.tuple(segment, separator), { maxLength: 8 })
  .map((parts) => parts.map(([name, sep]) => `${name}${sep}`).join(""));

const baseDir = fc.array(fc.constantFrom("srv", "app", "project", "a", "b"), {
  minLength: 1,
  maxLength: 4,
})
  .map((parts) => `/${parts.join("/")}`);

/** Reference containment: POSIX-normalize, then compare whole path segments. */
function referenceWithin(base: string, target: string): boolean {
  const resolvedBase = normalize(base).replace(/\/+$/, "") || "/";
  const resolved = normalize(target.replaceAll("\\", "/")).replace(/(.)\/+$/, "$1");
  return resolved === resolvedBase || resolved.startsWith(`${resolvedBase}/`);
}

describe("path containment properties", () => {
  it("agrees with POSIX normalization on whether a joined path stays inside its base", () => {
    fc.assert(
      fc.property(baseDir, relativePath, (base, relative) => {
        const target = joinPaths(base, relative);
        assertEquals(isWithinDirectory(base, target), referenceWithin(base, target), target);
      }),
      { numRuns: 5_000 },
    );
  });

  it("never accepts a path whose resolved form leaves the base", () => {
    fc.assert(
      fc.property(baseDir, relativePath, (base, relative) => {
        const target = joinPaths(base, relative);
        if (!isWithinDirectory(base, target)) return;
        const resolved = resolvePathSegments(target);
        assertEquals(resolved.split("/").includes(".."), false, resolved);
        assertEquals(resolved === base || resolved.startsWith(`${base}/`), true, resolved);
      }),
      { numRuns: 5_000 },
    );
  });

  it("resolves segments idempotently", () => {
    fc.assert(
      fc.property(fc.oneof(baseDir, relativePath), (path) => {
        const once = resolvePathSegments(path);
        assertEquals(resolvePathSegments(once), once);
      }),
      { numRuns: 5_000 },
    );
  });
});
