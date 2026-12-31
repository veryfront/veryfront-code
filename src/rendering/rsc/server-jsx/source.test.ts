import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { registerClientExports } from "./source.ts";

function instrument(source: string) {
  return registerClientExports(source, "/project/app/client.tsx", "/project", "scope");
}

it("registers client-marked local, imported, and forwarded runtime exports", async () => {
  const code = await instrument(`"use client";
import { Card as Imported } from "./card.tsx";
export { Imported as Card };
export { Button } from "./button.tsx";
export * from "./fields.tsx";
export type { Props } from "./types.ts";
export function List() { return <ul/>; }`);
  for (const name of ["Card", "Button", "List"]) {
    assertStringIncludes(code, `"/_vf_modules/app/client.tsx.js#${name}"`);
  }
  assertStringIncludes(code, "import * as __vfClientExport");
  assertStringIncludes(code, "registerClientStarExports");
  assertStringIncludes(code, "/** @jsxImportSource react */");
  assertEquals(code.includes('"/_vf_modules/app/client.tsx.js#Props"'), false);
});

it("routes direct React factory calls through the server boundary runtime", async () => {
  const code = await instrument(`import React, { createElement as h } from "react";
export function Page() { return React.createElement("main", null, h(Counter)); }`);
  assertStringIncludes(
    code,
    'return __vfCreateElement0("main", null, __vfCreateElement0(Counter))',
  );
  assertStringIncludes(code, "import { createBoundaryElement as __vfCreateElement0 }");
});

it("does not rewrite shadowed React bindings or calls in client modules", async () => {
  const shadowed =
    `import React from "react"; function other(React) { return React.createElement(); }`;
  assertEquals(await instrument(shadowed), shadowed);
  const client = await instrument(
    `"use client"; import React from "react"; export function Counter(){return React.createElement("button");}`,
  );
  assertStringIncludes(client, 'React.createElement("button")');
  assertEquals(client.includes("createBoundaryElement"), false);
});

it("preserves hoistable anonymous default function declarations", async () => {
  for (const prefix of ["function", "async function", "function*", "async function*"]) {
    const code = await instrument(`"use client"; export default ${prefix} () {}`);
    assertStringIncludes(code, `export default ${prefix} __vfClientExport2(`);
    assertStringIncludes(
      code,
      '__vfClientExport0(__vfClientExport2, "/_vf_modules/app/client.tsx.js#default"',
    );
  }
});
