import { walk } from "#std/fs";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { policyProblems } from "../../../scripts/api/public-api-policy.ts";

const root = new URL("../../../", import.meta.url);

describe("public API statuses", () => {
  it("gives every exported entry point exactly one status", async () => {
    const policy = JSON.parse(
      await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
    );
    const { exports } = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
    assertEquals(policyProblems(policy, Object.keys(exports)), []);
  });

  it("offers every internal entry point under veryfront/internal", async () => {
    const policy = JSON.parse(
      await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
    );
    const { exports } = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
    const statuses = Object.entries<{ status: string }>(policy.entries);
    for (const [entry, { status }] of statuses) {
      if (entry.startsWith("./internal/")) {
        assertEquals(status, "internal", entry);
      } else if (status === "internal") {
        // The same file: a second copy would split registries and classes.
        const moved = entry.replace("./", "./internal/");
        assertEquals(exports[moved], exports[entry], entry);
      }
    }
  });

  it("keeps extensions, the CLI and templates off entry points that are leaving the public package", async () => {
    const policy = JSON.parse(
      await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
    );
    const leaving = new Set(
      Object.entries<{ status: string }>(policy.entries)
        .filter(([entry, { status }]) =>
          status === "remove" || (status === "internal" && !entry.startsWith("./internal/"))
        )
        .map(([entry]) => entry.replace("./", "veryfront/")),
    );
    const found: string[] = [];
    for (const directory of ["extensions/", "cli/", "templates/"]) {
      let scanned = 0;
      for await (
        const file of walk(new URL(directory, root), {
          exts: [".ts", ".tsx", ".json"],
          includeDirs: false,
          skip: [/node_modules/, /\/npm\//, /\.generated\./],
        })
      ) {
        scanned++;
        const source = await Deno.readTextFile(file.path);
        for (const match of source.matchAll(/["'](veryfront\/[^"']+)["']/g)) {
          const specifier = match[1];
          if (specifier && leaving.has(specifier)) found.push(`${file.path}: ${specifier}`);
        }
      }
      assert(scanned > 20, `only ${scanned} files scanned in ${directory}`);
    }
    assertEquals(found, []);
  });

  it("marks exactly the beta entry points with @beta in their module docs", async () => {
    const policy = JSON.parse(
      await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
    );
    const { exports } = JSON.parse(await Deno.readTextFile(new URL("deno.json", root)));
    const statuses = Object.entries<{ status: string }>(policy.entries);
    for (const [entry, { status }] of statuses) {
      // Internal and leaving paths can point at the same file as another path.
      if (status !== "beta" && status !== "stable") continue;
      const source = await Deno.readTextFile(new URL(exports[entry], root));
      const start = source.indexOf("/**");
      const moduleDoc = source.slice(start, source.indexOf("*/", start));
      const marked = start === 0 && /^ \* @beta$/m.test(moduleDoc);
      assertEquals(marked, status === "beta", `${entry} (${exports[entry]})`);
    }
  });

  it("tags every beta name on a stable entry point with @beta where it is declared", async () => {
    const policy = JSON.parse(
      await Deno.readTextFile(new URL("scripts/api/public-api.json", root)),
    );
    const untagged = new Set(
      Object.values<{ unstableExports?: string[] }>(policy.entries)
        .flatMap(({ unstableExports }) => unstableExports ?? []),
    );
    const declaration =
      /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\nexport (?:async )?(?:function|const|type|interface|class) (\w+)/g;
    for await (
      const file of walk(new URL("src/", root), {
        exts: [".ts", ".tsx"],
        includeDirs: false,
        skip: [/\.test\./, /\.generated\./],
      })
    ) {
      for (const [, doc, name] of (await Deno.readTextFile(file.path)).matchAll(declaration)) {
        if (doc && name && /@beta\b/.test(doc)) untagged.delete(name);
      }
    }
    assertEquals([...untagged], []);
  });
});
