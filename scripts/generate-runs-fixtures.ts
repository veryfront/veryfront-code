/** Generate the SDK fixtures from the vendored, pinned Runs OpenAPI examples. */
import { fromFileUrl } from "#std/path";
import { RUNS_OPERATIONS } from "../src/runs/target/operations.ts";
interface Schema {
  $ref?: string;
  default?: unknown;
  enum?: unknown[];
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  allOf?: Schema[];
  if?: Schema;
  then?: Schema;
  not?: Schema;
  required?: string[];
  const?: unknown;
}
interface ExampleMedia {
  schema?: Schema;
  examples?: Record<string, { value: unknown }>;
}
interface ContractParameter {
  name: string;
  in: string;
  required?: boolean;
  example?: unknown;
}
interface ContractOperation {
  operationId: string;
  parameters?: ContractParameter[];
  requestBody?: { content: Record<string, ExampleMedia> };
  responses: Record<string, { content?: Record<string, ExampleMedia> }>;
}
export interface RunsExampleDocument {
  components?: { schemas: Record<string, Schema> };
  paths: Record<string, ContractPathItem>;
}
const HTTP_METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
] as const;
/** A path item: operations by HTTP method, plus shared parameters and ignored metadata. */
type ContractPathItem =
  & Partial<Record<(typeof HTTP_METHODS)[number], ContractOperation>>
  & { parameters?: ContractParameter[] };

function isHttpMethod(key: string): key is (typeof HTTP_METHODS)[number] {
  return (HTTP_METHODS as readonly string[]).includes(key);
}

/** Path-level parameters, overridden by operation parameters with the same name and location. */
function mergeParameters(
  shared: ContractParameter[] = [],
  own: ContractParameter[] = [],
): ContractParameter[] {
  const key = (parameter: ContractParameter) =>
    `${parameter.in}:${parameter.name}`;
  const owned = new Set(own.map(key));
  return [...shared.filter((parameter) => !owned.has(key(parameter))), ...own];
}
interface Fixture {
  input: Record<string, unknown>;
  url: string;
  response: { status: number; body: unknown };
}

function firstExample(media: ExampleMedia, context: string): unknown {
  const example = Object.values(media.examples ?? {})[0];
  if (!example) throw new Error(`Missing ${context}`);
  return example.value;
}

/** Generated request types include schema defaults as required properties. */
function withDefaults(
  value: unknown,
  schema: Schema | undefined,
  document: RunsExampleDocument,
): unknown {
  if (!schema) return value;
  if (schema.$ref) {
    return withDefaults(
      value,
      document.components?.schemas[schema.$ref.split("/").pop()!],
      document,
    );
  }
  if (value === undefined) return schema.default;
  if (Array.isArray(value)) {
    return value.map((item) => withDefaults(item, schema.items, document));
  }
  if (value === null || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  if (schema.anyOf) {
    const variant = schema.anyOf.find((candidate) =>
      Object.entries(candidate.properties ?? {}).every(([key, property]) =>
        !property.enum || property.enum.includes(object[key])
      )
    );
    return withDefaults(value, variant, document);
  }
  const result = { ...object };
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    const resolved = withDefaults(object[key], property, document);
    if (resolved !== undefined) result[key] = resolved;
  }
  return result;
}

/** Preserve the first named request and success example of each contract operation. */
export function extractRunsFixtures(
  document: RunsExampleDocument,
  operationIds?: ReadonlySet<string>,
): Record<string, Fixture> {
  const fixtures: Record<string, Fixture> = {};
  for (const [path, pathItem] of Object.entries(document.paths)) {
    for (const method of Object.keys(pathItem).filter(isHttpMethod)) {
      const operation = pathItem[method];
      if (!operation) continue;
      const id = operation.operationId;
      if (operationIds && !operationIds.has(id)) continue;
      const input: Record<string, unknown> = {};
      let url = path;
      const query = new URLSearchParams();
      for (
        const parameter of mergeParameters(
          pathItem.parameters,
          operation.parameters,
        )
      ) {
        if (parameter.example === undefined) {
          if (parameter.required) {
            throw new Error(
              `Missing parameter example: ${id}/${parameter.name}`,
            );
          }
          continue;
        }
        const group = parameter.in === "header" ? "headers" : parameter.in;
        const values = (input[group] ??= {}) as Record<string, unknown>;
        values[parameter.name] = parameter.example;
        if (parameter.in === "path") {
          url = url.replace(
            `{${parameter.name}}`,
            encodeURIComponent(String(parameter.example)),
          );
        } else if (parameter.in === "query") {
          const items = Array.isArray(parameter.example)
            ? parameter.example
            : [parameter.example];
          for (const item of items) {
            if (item != null) query.append(parameter.name, String(item));
          }
        }
      }
      if (query.size) url += `?${query}`;
      if (operation.requestBody) {
        const media = operation.requestBody.content["application/json"]!;
        input.body = withDefaults(
          firstExample(media, `request example: ${id}`),
          media.schema,
          document,
        );
      }
      const success = Object.entries(operation.responses).find(([status]) =>
        /^2\d\d$/.test(status)
      );
      if (!success) throw new Error(`Missing success response: ${id}`);
      const [status, response] = success;
      const media = response.content && Object.values(response.content)[0];
      fixtures[id] = {
        input,
        url,
        response: {
          status: Number(status),
          body: media
            ? firstExample(media, `response example: ${id}`)
            : undefined,
        },
      };
    }
  }
  return fixtures;
}

/** Emit typed TypeScript so incompatible contract examples still fail typechecking. */
export function renderRunsFixtures(document: RunsExampleDocument): string {
  const entries = Object.entries(
    extractRunsFixtures(document, new Set(Object.keys(RUNS_OPERATIONS))),
  ).map((
    [id, fixture],
  ) =>
    `${JSON.stringify(id)}: { input: ${
      JSON.stringify(fixture.input, null, 2)
    }, url: ${
      JSON.stringify(fixture.url)
    }, response: { status: ${fixture.response.status}, body: ${
      JSON.stringify(fixture.response.body, null, 2) ?? "undefined"
    } } }`
  );
  return `// Generated by scripts/generate-runs-fixtures.ts. Do not edit.\nimport type { RunsOperationId } from "../target/client.ts";\nimport type { RunsOperationFixture } from "../target/client.test-helpers.ts";\n\nexport const RUNS_OPERATION_FIXTURES: { [K in RunsOperationId]: RunsOperationFixture<K> } = {\n${
    entries.join(",\n")
  }\n};\n`;
}

/** Response schemas the SDK validates against, with their referenced components. */
export const RUNS_RESPONSE_SCHEMA_ROOTS = [
  "Run",
  "CreateRunResult",
  "CreatedRun",
  "RunCreationReceipt",
  "OkResponse",
  "ListRunsResponse",
  "RunStreamFrame",
  "RunEvent",
  "ListRunEventsResponse",
  "TargetRunEventsResponse",
  "TargetRunEvent",
  "ExactRunEvent",
  "ExactRunEventsResponse",
  "RunEventSnapshot",
  "RunEventSummary",
  "ListRunEventTypesResponse",
  "RunWait",
  "InputRequest",
  "ListInputRequestsResponse",
  "InputResponse",
] as const;

const DOCUMENTATION_KEYWORDS = new Set([
  "description",
  "example",
  "examples",
  "title",
]);

function withoutDocumentation(node: unknown, inProperties = false): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => withoutDocumentation(item));
  }
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) =>
        inProperties ||
        (!DOCUMENTATION_KEYWORDS.has(key) && !key.startsWith("x-"))
      )
      .map(([key, value]) => [
        key,
        withoutDocumentation(
          value,
          !inProperties &&
            (key === "properties" || key === "patternProperties"),
        ),
      ]),
  );
}

function collectReferences(node: unknown, names: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectReferences(item, names);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref" && typeof value === "string") {
      names.add(value.replace("#/components/schemas/", ""));
    } else collectReferences(value, names);
  }
}

// This pin still requires error on metadata-only failures. Remove this
// reconciliation when the pin includes veryfront/veryfront-issue-inbox#6963.
function responseSchema(name: string, schema: Schema): unknown {
  const copy = structuredClone(schema);
  if (name === "Run" || name === "CreatedRun") {
    const condition = copy.allOf?.find((member) =>
      member.then?.required?.includes("error")
    );
    if (condition?.if && !condition.if.not) {
      condition.if.not = {
        required: ["content_redacted"],
        properties: { content_redacted: { const: true } },
      };
    }
  }
  return withoutDocumentation(copy);
}

/** The response schemas the SDK validates, and every component they reference, without documentation. */
export function extractRunsResponseSchemas(
  document: RunsExampleDocument,
): Record<string, unknown> {
  const schemas = document.components?.schemas ?? {};
  const pending: string[] = [...RUNS_RESPONSE_SCHEMA_ROOTS];
  const selected = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (selected.has(name)) continue;
    const schema = schemas[name];
    if (schema === undefined) {
      throw new Error(`Missing contract schema ${name}`);
    }
    selected.add(name);
    const references = new Set<string>();
    collectReferences(responseSchema(name, schema), references);
    pending.push(...references);
  }
  return Object.fromEntries(
    [...selected].sort((a, b) => a.localeCompare(b, "en")).map((
      name,
    ) => [name, responseSchema(name, schemas[name])]),
  );
}

/** The generated module holding the SDK's response validation schemas. */
export function renderRunsResponseSchemas(
  document: RunsExampleDocument,
): string {
  const names = RUNS_RESPONSE_SCHEMA_ROOTS.map((name) => JSON.stringify(name));
  return `// Generated by scripts/generate-runs-fixtures.ts. Do not edit.
/** Response components available for direct validation. */
export type GeneratedRunsResponseSchemaName = ${names.join(" | ")};

/** Response validation schemas from openapi.target.json, keyed by component name. */\nexport const RUNS_RESPONSE_SCHEMAS: Readonly<Record<string, unknown>> = ${
    JSON.stringify(extractRunsResponseSchemas(document), null, 2)
  };\n`;
}

async function runDeno(args: string[]): Promise<void> {
  const result = await new Deno.Command("deno", { args }).output();
  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

/** Write generated fixtures and refresh the pin for a contract directory. */
export async function generateRunsFixtures(directory: URL): Promise<void> {
  const source = new URL("openapi.target.json", directory);
  const output = new URL("runs-fixtures.generated.ts", directory);
  const document: RunsExampleDocument = JSON.parse(
    await Deno.readTextFile(source),
  );
  const schemasOutput = new URL(
    "runs-response-schemas.generated.ts",
    directory,
  );
  await Deno.writeTextFile(output, renderRunsFixtures(document));
  await Deno.writeTextFile(schemasOutput, renderRunsResponseSchemas(document));
  await runDeno(["fmt", fromFileUrl(output), fromFileUrl(schemasOutput)]);
  const pinUrl = new URL("pin.json", directory);
  const pin = JSON.parse(await Deno.readTextFile(pinUrl));
  for (
    const file of [
      "runs-api.generated.ts",
      "openapi.target.json",
      "runs-fixtures.generated.ts",
      "runs-response-schemas.generated.ts",
    ]
  ) {
    const hash = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        await Deno.readFile(new URL(file, directory)),
      ),
    );
    pin.files[file] = Array.from(
      hash,
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
  }
  pin.fixturesGeneratedBy = "deno task contracts:runs:fixtures";
  await Deno.writeTextFile(pinUrl, JSON.stringify(pin, null, 2) + "\n");
}

if (import.meta.main) {
  const directory = new URL("../src/runs/contract/", import.meta.url);
  await generateRunsFixtures(directory);
  // A contract example that no longer satisfies the SDK types fails regeneration here.
  await runDeno([
    "check",
    fromFileUrl(new URL("runs-fixtures.generated.ts", directory)),
  ]);
}
