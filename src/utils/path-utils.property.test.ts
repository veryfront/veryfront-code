import "#veryfront/schemas/_test-setup.ts";
import fc from "npm:fast-check@4.11.1";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getDirectory,
  getEsbuildLoader,
  getExtension,
  getExtensionName,
  hasHashedFilename,
  joinPath,
} from "./path-utils.ts";

// These properties cover filename and joining exports, independently of the
// normalization/containment properties in security/path-validation.
const segment = fc.array(fc.constantFrom("a", "B", "0", "_", "日"), { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(""));
const options = { numRuns: 300 };

describe("generated path utility contracts", () => {
  it("extension extraction ignores dotted directories and preserves case only in getExtension", () => {
    fc.assert(
      fc.property(
        segment,
        segment,
        fc.constantFrom("TS", "tsx", "JsX", "js", "json"),
        fc.constantFrom("/", "\\"),
        (dir, stem, ext, sep) => {
          const path = `${dir}.old${sep}${stem}.${ext}`;
          assertEquals(getExtension(path), `.${ext}`);
          assertEquals(getExtensionName(path), ext.toLowerCase());
          const loaders: Record<string, string> = { ts: "ts", tsx: "tsx", jsx: "jsx" };
          assertEquals(getEsbuildLoader(path), loaders[ext.toLowerCase()] ?? "js");
          assertEquals(getExtension(`${dir}.old${sep}${stem}`), "");
          assertEquals(getExtensionName(`${dir}.old${sep}${stem}.`), "");
        },
      ),
      options,
    );
  });

  it("joinPath trims one boundary separator; getDirectory returns the normalized parent", () => {
    fc.assert(
      fc.property(segment, segment, fc.boolean(), fc.boolean(), (parent, child, left, right) => {
        assertEquals(
          joinPath(`/${parent}${left ? "/" : ""}`, `${right ? "/" : ""}${child}`),
          `/${parent}/${child}`,
        );
        assertEquals(getDirectory(`/${parent}\\${child}/`), `/${parent}`);
        assertEquals(getDirectory(`/${child}`), "/");
      }),
      options,
    );
  });

  it("hashed filenames require at least eight lowercase hex digits between dots", () => {
    const hex = fc.array(fc.constantFrom("0", "1", "a", "f"), { minLength: 8, maxLength: 20 }).map((
      chars,
    ) => chars.join(""));
    fc.assert(
      fc.property(segment, hex, (stem, hash) => {
        assertEquals(hasHashedFilename(`${stem}.${hash}.js`), true);
        assertEquals(hasHashedFilename(`${stem}.${hash.slice(0, 7)}.js`), false);
        assertEquals(hasHashedFilename(`${stem}.g${hash}.js`), false);
        assertEquals(hasHashedFilename(`${stem}.${hash}`), false);
      }),
      options,
    );
  });
});
