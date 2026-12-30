#!/usr/bin/env -S deno run --allow-read --allow-write
/**
 * Refresh the guide's existing type subset from the API's printed SDL.
 *
 * deno run --allow-read --allow-write scripts/docs/generate-integrations-graphql-schema.ts <SDL> <API-commit>
 *
 * Query and Mutation retain only the operations already covered by the guide.
 * Other selected types retain all served fields, including new fields. Referenced
 * types are not added implicitly. The deprecated executeIntegrationTool alias is
 * always excluded.
 */
import type {
  GraphqlSchemaSnapshot,
  GraphqlSchemaType,
} from "./guide-snippets.ts";

const SNAPSHOT = new URL(
  "./fixtures/integrations-graphql-schema.json",
  import.meta.url,
);
const BUILTINS = new Set(["Boolean", "Float", "ID", "Int", "String"]);
const TYPE = String
  .raw`(?:\[\s*[_A-Za-z][_0-9A-Za-z]*\s*!?\s*\]|[_A-Za-z][_0-9A-Za-z]*)\s*!?`;

function sorted<T>(entries: [string, T][]): Record<string, T> {
  return Object.fromEntries(
    entries.toSorted(([a], [b]) => {
      if (a < b) return -1;
      if (a > b) return 1;
      return 0;
    }),
  );
}

/** Read field declarations from printed SDL; fail rather than omit unsupported syntax. */
function declarations(body: string, argumentsAllowed: boolean) {
  body = body.replaceAll(",", " ");
  const pattern = new RegExp(
    String.raw`\s*([_A-Za-z][_0-9A-Za-z]*)\s*(\([^)]*\))?\s*:\s*(${TYPE})\s*`,
    "y",
  );
  const fields: [string, { type: string; args: Record<string, string> }][] = [];
  let position = 0;
  while (body.slice(position).trim()) {
    pattern.lastIndex = position;
    const match = pattern.exec(body);
    if (!match || (!argumentsAllowed && match[2])) {
      throw new Error("Unsupported SDL field declaration");
    }
    position = pattern.lastIndex;
    const args = match[2]
      ? sorted(
        declarations(match[2].slice(1, -1), false).map((
          [name, field],
        ) => [name, field.type]),
      )
      : {};
    fields.push([match[1]!, { type: match[3]!.replaceAll(/\s/g, ""), args }]);
  }
  return fields;
}

function selectedOperations(
  body: string,
  name: string,
  previous: GraphqlSchemaSnapshot,
): string {
  // Read only the selected operations, not the rest of the API surface.
  const selected = new Set(Object.keys(previous[name]?.fields ?? {}));
  selected.delete("executeIntegrationTool");
  const operations = [...body.matchAll(
    new RegExp(
      String.raw`\b([_A-Za-z]\w*)\s*(\([^)]*\))?\s*:\s*${TYPE}`,
      "g",
    ),
  )].filter((match) => selected.has(match[1]!)).map((match) => match[0]).join(
    "\n",
  );
  for (const field of selected) {
    const declaration = new RegExp(String.raw`\b${field}\s*(?=[(:])`);
    if (declaration.test(body) && !declaration.test(operations)) {
      throw new Error(`Unsupported SDL operation ${name}.${field}`);
    }
  }
  return operations;
}

function snapshotType(
  name: string,
  definition: { kind: string; body: string },
  previous: GraphqlSchemaSnapshot,
): GraphqlSchemaType {
  if (definition.kind === "scalar" || definition.kind === "enum") {
    return { kind: definition.kind.toUpperCase() };
  }
  if (definition.kind === "input") {
    return {
      inputFields: sorted(
        declarations(definition.body, false).map((
          [field, value],
        ) => [field, value.type]),
      ),
      kind: "INPUT_OBJECT",
    };
  }
  if (!definition.body.trim()) {
    throw new Error(`Unsupported SDL type declaration ${name}`);
  }
  const body = name === "Query" || name === "Mutation"
    ? selectedOperations(definition.body, name, previous)
    : definition.body;
  return { fields: sorted(declarations(body, true)), kind: "OBJECT" };
}

export function generateIntegrationSnapshot(
  sdl: string,
  previous: GraphqlSchemaSnapshot,
  commit: string,
): Record<string, GraphqlSchemaType | string> {
  if (!/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error("Supply the full API commit SHA");
  }
  // Descriptions are strings, not declarations (and may contain braces or #).
  const source = sdl.replace(
    /"""(?:\\[\s\S]|[^\\])*?"""|"(?:\\.|[^"\\])*"|#[^\n]*/g,
    " ",
  );
  const types = new Map(
    [...source.matchAll(
      /\b(type|input|scalar|enum)\s+([_A-Za-z]\w*)\s*(?:\{([^{}]*)\})?/g,
    )].map((match) =>
      [match[2]!, { kind: match[1]!, body: match[3] ?? "" }] as const
    ),
  );
  const result: [string, GraphqlSchemaType][] = [];
  for (
    const name of Object.keys(previous).filter((name) => name !== "_source")
  ) {
    if (BUILTINS.has(name)) {
      result.push([name, { kind: "SCALAR" }]);
      continue;
    }
    const definition = types.get(name);
    if (!definition) throw new Error(`SDL has no type ${name}`);
    result.push([name, snapshotType(name, definition, previous)]);
  }
  return {
    _source:
      `Generated from veryfront/veryfront-api docs/reference/graphql-schema.graphql at ${commit}. Existing type subset only; Query and Mutation retain the guide operations. The deprecated executeIntegrationTool alias is excluded. Refresh with scripts/docs/generate-integrations-graphql-schema.ts <SDL> <API-commit>.`,
    ...sorted(result),
  };
}

if (import.meta.main) {
  const [path, commit] = Deno.args;
  if (!path || !commit || Deno.args.length !== 2) {
    throw new Error(
      "Usage: generate-integrations-graphql-schema.ts <SDL> <API-commit>",
    );
  }
  const previous = JSON.parse(
    await Deno.readTextFile(SNAPSHOT),
  ) as GraphqlSchemaSnapshot;
  const snapshot = generateIntegrationSnapshot(
    await Deno.readTextFile(path),
    previous,
    commit,
  );
  await Deno.writeTextFile(SNAPSHOT, JSON.stringify(snapshot, null, 2) + "\n");
}
