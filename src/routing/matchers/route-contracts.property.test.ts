import "#veryfront/schemas/_test-setup.ts";
import fc from "npm:fast-check@4.11.1";
import {
  assertEquals,
  assertGreater,
  assertNotStrictEquals,
  assertStrictEquals,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { PageRouteMatcher } from "./pattern-route-matcher.ts";
import { matchRoute } from "./route-matcher.ts";
import { getSpecificityScore, parseRoute } from "./route-parser.ts";

// Export inventory: parseRoute preserves metadata and anchors literal/parameter
// patterns; getSpecificityScore orders equal-depth routes. matchRoute extracts
// decoded scalars/arrays or returns null. PageRouteMatcher adds normalization,
// specificity, cached hits/misses, invalidation, clearCache and a copied getRoutes.
// fast-check reports the seed and shrink path on failure; keep both for replay.
const options = { numRuns: 300 };
const literal = fc.array(fc.constantFrom("a", "z", "0", ".", "+", "(", ")", "$", "^", "|"), {
  minLength: 1,
  maxLength: 8,
}).map((chars) => `s${chars.join("")}`);
const name = fc.integer({ min: 0, max: 30 }).map((n) => `p_${n}`);
// Expectations belong to the generator, including decode failure's raw fallback.
const value = fc.oneof(
  literal.map((text) => ({ wire: encodeURIComponent(text), decoded: text })),
  fc.constantFrom(
    { wire: "%E6%97%A5%E6%9C%AC", decoded: "日本" },
    { wire: "%F0%9F%8C%8D", decoded: "🌍" },
    { wire: "a%2Fb", decoded: "a/b" },
    { wire: "%5C", decoded: "\\" },
    { wire: "%252F", decoded: "%2F" },
    { wire: "%", decoded: "%" },
    { wire: "%zz", decoded: "%zz" },
    { wire: "%E0%A4%A", decoded: "%E0%A4%A" },
    { wire: "%41%zz", decoded: "%41%zz" },
  ),
);
const routeCase = fc.tuple(literal, name, value, fc.array(value, { minLength: 1, maxLength: 4 }))
  .chain(([prefix, param, single, tail]) =>
    fc.constantFrom(
      {
        pattern: `/${prefix}`,
        path: `/${prefix}`,
        names: [],
        params: {},
        catchAll: false,
        optional: false,
      },
      {
        pattern: `/${prefix}/[${param}]/[other]`,
        path: `/${prefix}/${single.wire}/${tail[0]!.wire}`,
        names: [param, "other"],
        params: { [param]: single.decoded, other: tail[0]!.decoded },
        catchAll: false,
        optional: false,
      },
      {
        pattern: `/${prefix}/[...${param}]`,
        path: `/${prefix}/${tail.map((v) => v.wire).join("//")}/`,
        names: [param],
        params: { [param]: tail.map((v) => v.decoded) },
        catchAll: true,
        optional: false,
      },
      ...[false, true].map((empty) => ({
        pattern: `/${prefix}/[[...${param}]]`,
        path: empty ? `/${prefix}` : `/${prefix}/${tail.map((v) => v.wire).join("/")}`,
        names: [param],
        params: { [param]: empty ? [] : tail.map((v) => v.decoded) },
        catchAll: true,
        optional: true,
      })),
    )
  );

describe("generated route contracts", () => {
  it("parseRoute preserves metadata; matchRoute extracts generator-owned values", () => {
    fc.assert(
      fc.property(routeCase, (sample) => {
        const route = parseRoute(sample.pattern, "page.tsx");
        assertEquals(route.pattern, sample.pattern);
        assertEquals(route.page, "page.tsx");
        assertEquals(route.paramNames, sample.names);
        assertEquals(route.isCatchAll, sample.catchAll);
        assertEquals(route.isOptionalCatchAll, sample.optional);
        assertEquals(route.regex?.test(sample.path), true);
        const match = matchRoute(sample.path, route);
        assertEquals(match?.params, sample.params);
        assertEquals(match?.route, route);
        // A different first literal segment cannot match, even with bad escapes.
        assertEquals(matchRoute(`/miss${sample.path}/%zz`, route), null);
        assertEquals(matchRoute(`/extra${sample.path}`, route), null);
      }),
      options,
    );
  });

  it("parameter and required catch-all reject empty tails and extra scalar segments", () => {
    fc.assert(
      fc.property(literal, name, value, (prefix, param, item) => {
        for (const token of [`[${param}]`, `[...${param}]`]) {
          const route = parseRoute(`/${prefix}/${token}`, "page.tsx");
          assertEquals(matchRoute(`/${prefix}`, route), null);
          assertEquals(matchRoute(`/${prefix}/`, route), null);
        }
        const scalar = parseRoute(`/${prefix}/[${param}]`, "page.tsx");
        assertEquals(matchRoute(`/${prefix}/${item.wire}/extra`, scalar), null);
        const optional = parseRoute(`/${prefix}/[[...${param}]]`, "page.tsx");
        for (const suffix of ["", "/", "///"]) {
          assertEquals(matchRoute(`/${prefix}${suffix}`, optional)?.params, { [param]: [] });
        }
      }),
      options,
    );
  });

  it("PageRouteMatcher normalizes separators and keeps cache operations transparent", () => {
    fc.assert(
      fc.property(routeCase, (sample) => {
        const matcher = new PageRouteMatcher();
        assertEquals(matcher.match(sample.path), null);
        matcher.addRoute(sample.pattern, "page.tsx");
        assertEquals(matcher.match(sample.path)?.params, sample.params);
        assertEquals(matcher.match(`${sample.path}///`)?.params, sample.params);
        assertEquals(matcher.match(sample.path.replaceAll("/", "\\"))?.params, sample.params);
        const cached = matcher.match(sample.path);
        assertStrictEquals(matcher.match(sample.path), cached);
        matcher.clearCache();
        const refreshed = matcher.match(sample.path);
        assertNotStrictEquals(refreshed, cached);
        assertEquals(refreshed?.params, sample.params);
        const snapshot = matcher.getRoutes();
        snapshot.pop();
        assertEquals(matcher.getRoutes().length, 1);
        assertEquals(matcher.match(`/miss${sample.path}/%zz`), null);
      }),
      options,
    );
  });

  it("specificity selects static, scalar, catch-all, optional regardless of insertion order", () => {
    fc.assert(
      fc.property(
        literal,
        fc.shuffledSubarray([0, 1, 2, 3], {
          minLength: 4,
          maxLength: 4,
        }),
        (prefix, order) => {
          const patterns = [
            `/${prefix}/fixed`,
            `/${prefix}/[id]`,
            `/${prefix}/[...tail]`,
            `/${prefix}/[[...tail]]`,
          ];
          const matcher = new PageRouteMatcher();
          for (const index of order) matcher.addRoute(patterns[index]!, `${index}.tsx`);
          for (let index = 0; index < 3; index++) {
            assertGreater(
              getSpecificityScore(parseRoute(patterns[index]!, "")),
              getSpecificityScore(parseRoute(patterns[index + 1]!, "")),
            );
          }
          for (
            const [suffix, expected] of [["/fixed", 0], ["/other", 1], ["/a/b", 2], [
              "",
              3,
            ]] as const
          ) {
            assertEquals(matcher.match(`/${prefix}${suffix}`)?.route.page, `${expected}.tsx`);
          }
          matcher.addRoute(`/${prefix}/other`, "late.tsx");
          assertEquals(matcher.match(`/${prefix}/other`)?.route.page, "late.tsx");
        },
      ),
      options,
    );
  });
});
