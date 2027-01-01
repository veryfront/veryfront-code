import openapiTS, { astToString } from "npm:openapi-typescript@7.13.0";

interface Parameter {
  name: string;
  in: string;
  required?: boolean;
  style?: string;
  explode?: boolean;
  $ref?: string;
}
interface Metadata {
  domain: string;
  audience: string;
  sdk?: { exclude?: string; reason?: string };
}
interface Operation {
  operationId?: string;
  deprecated?: boolean;
  description?: string;
  parameters?: Parameter[];
  requestBody?: {
    required?: boolean;
    content?: Record<string, unknown>;
    $ref?: string;
  };
  responses?: Record<
    string,
    { content?: Record<string, unknown>; $ref?: string }
  >;
  "x-veryfront-operation"?: Metadata;
  "x-canonical-documentation"?: { domain?: string };
}
type PathItem =
  & { parameters?: Parameter[] }
  & Partial<
    Record<
      | "get"
      | "post"
      | "put"
      | "patch"
      | "delete"
      | "head"
      | "options"
      | "trace",
      Operation
    >
  >;
/** The API-owned SDK kit, rather than the browser OpenAPI document. */
export interface KitDocument {
  openapi: string;
  info: { title: string; version: string };
  "x-veryfront-kit": { format: number };
  paths: Record<string, PathItem>;
  "x-veryfront-internal"?: { paths: Record<string, PathItem> };
  [key: string]: unknown;
}
/** One public or internal contract operation, including explicit exclusions. */
export interface SdkOperation {
  id: string;
  domain: string;
  internal: boolean;
  excluded?: string;
  /** Why the operation is deprecated and what replaces it, for the `@deprecated` tag. */
  deprecated?: string;
  route: string;
  method: string;
  parameters: Parameter[];
  bodyRequired: boolean;
  media: string[];
  raw: boolean;
  emptyStatuses: number[];
  responseMedia?: string[];
  nullQueryDefaults?: Record<string, Record<string, string>>;
}
const METHODS = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
] as const;
function resolve<T>(document: KitDocument, value: T): T {
  const ref = (value as { $ref?: string })?.$ref;
  if (!ref) return value;
  if (!ref.startsWith("#/")) throw new Error(`External reference: ${ref}`);
  let current: unknown = document;
  for (const part of ref.slice(2).split("/")) {
    current = (current as Record<string, unknown>)
      ?.[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  if (!current || (current as { $ref?: string }).$ref) {
    throw new Error(`Unresolved reference: ${ref}`);
  }
  return current as T;
}
function operationMetadata(
  operation: Operation,
  internal: boolean,
  route: string,
  method: string,
) {
  const id = operation.operationId;
  const metadata = operation["x-veryfront-operation"];
  if (
    !id || !/^[a-zA-Z_$][\w$]*$/.test(id) || !metadata ||
    !/^[a-z][a-z-]*$/.test(metadata.domain) ||
    metadata.audience !== (internal ? "internal" : "public")
  ) {
    throw new Error(`Missing or invalid SDK metadata: ${method} ${route}`);
  }
  if (metadata.sdk?.exclude && !metadata.sdk.reason) {
    throw new Error(`Missing exclusion reason: ${id}`);
  }
  const domain = internal
    ? metadata.domain
    : operation["x-canonical-documentation"]?.domain;
  if (!domain || !/^[a-z][a-z-]*$/.test(domain)) {
    throw new Error(
      `Missing or invalid SDK reference area: ${method} ${route}`,
    );
  }
  return { id, metadata, domain };
}
function operationParameters(
  document: KitDocument,
  item: PathItem,
  operation: Operation,
  route: string,
  id: string,
): Parameter[] {
  const parameters = new Map<string, Parameter>();
  for (
    const raw of [...(item.parameters ?? []), ...(operation.parameters ?? [])]
  ) {
    const parameter = resolve(document, raw);
    const styles: Record<string, string> = {
      path: "simple",
      query: "form",
      header: "simple",
    };
    const supported = styles[parameter.in];
    if (
      !supported ||
      (parameter.style !== undefined && parameter.style !== supported)
    ) {
      throw new Error(
        `Unsupported parameter serialization: ${id} ${parameter.in}:${parameter.name}`,
      );
    }
    parameters.set(`${parameter.in}:${parameter.name}`, parameter);
  }
  for (const match of route.matchAll(/\{([^}]+)\}/g)) {
    if (!parameters.has(`path:${match[1]}`)) {
      throw new Error(`Missing path parameter: ${id} ${match[1]}`);
    }
  }
  return [...parameters.values()];
}
function responseContract(document: KitDocument, operation: Operation) {
  const responses = Object.entries(operation.responses ?? {}).filter((
    [status],
  ) => status.startsWith("2"));
  const media = (response: NonNullable<Operation["responses"]>[string]) =>
    Object.keys(resolve(document, response).content ?? {});
  const responseMedia = [
    ...new Set(responses.flatMap(([, response]) => media(response))),
  ];
  const raw = responseMedia.some((type) =>
    type !== "application/json" && !type.endsWith("+json")
  );
  return {
    ...(raw ? { responseMedia } : {}),
    emptyStatuses: responses.filter(([status, response]) =>
      /^2\d\d$/.test(status) && media(response).length === 0
    ).map(([status]) => Number(status)),
    raw,
  };
}
const DEPRECATION_MARKER = "**Deprecated.**";
/**
 * The deprecation note an editor should show, taken from the operation
 * description's `**Deprecated.**` paragraph, which names the replacement.
 *
 * A deprecated operation whose description omits that paragraph still gets a
 * tag: a missing note must not quietly drop the signal, and must not block a
 * contract pin either.
 */
function deprecationNote(operation: Operation): string | undefined {
  if (operation.deprecated !== true) return undefined;
  const description = operation.description ?? "";
  const marker = description.indexOf(DEPRECATION_MARKER);
  if (marker === -1) return "This operation is deprecated.";
  const note = description.slice(marker + DEPRECATION_MARKER.length)
    .replace(/\s+/g, " ")
    .trim();
  return note.length > 0 ? note : "This operation is deprecated.";
}
function collectPath(
  document: KitDocument,
  internal: boolean,
  route: string,
  item: PathItem,
): SdkOperation[] {
  const result: SdkOperation[] = [];
  for (const method of METHODS) {
    const operation = item[method];
    if (!operation) continue;
    const { id, metadata, domain } = operationMetadata(
      operation,
      internal,
      route,
      method,
    );
    const body = operation.requestBody &&
      resolve(document, operation.requestBody);
    const excluded = metadata.sdk?.exclude ? metadata.sdk.reason : undefined;
    const deprecated = deprecationNote(operation);
    result.push({
      id,
      domain,
      internal,
      ...(excluded ? { excluded } : {}),
      ...(deprecated ? { deprecated } : {}),
      route,
      method: method.toUpperCase(),
      parameters: operationParameters(document, item, operation, route, id),
      bodyRequired: body?.required === true,
      media: Object.keys(body?.content ?? {}),
      ...responseContract(document, operation),
      // REST has no null UUID spelling. PREVIEW without a branch is the
      // contract-equivalent representation of explicitly selecting current main.
      ...(["listEmbeddings", "getChunkEmbedding"].includes(id)
        ? { nullQueryDefaults: { branch_id: { environment: "PREVIEW" } } }
        : {}),
    });
  }
  return result;
}
/** Fail closed on incomplete metadata, duplicate methods and unsupported contract formats. */
export function collectOperations(document: KitDocument): SdkOperation[] {
  if (document["x-veryfront-kit"]?.format !== 2) {
    throw new Error("Unsupported SDK kit format");
  }
  const result = [
    ...Object.entries(document.paths).flatMap(([route, item]) =>
      collectPath(document, false, route, item)
    ),
    ...Object.entries(document["x-veryfront-internal"]?.paths ?? {}).flatMap((
      [route, item],
    ) => collectPath(document, true, route, item)),
  ];
  const ids = new Set<string>();
  for (const { id } of result) {
    if (ids.has(id)) throw new Error(`Duplicate operation ID: ${id}`);
    ids.add(id);
  }
  return result.sort((a, b) => a.id.localeCompare(b.id, "en"));
}
const banner = "// Generated by scripts/generate-api-sdk.ts. Do not edit.\n";
/** Tag a retired method so editors and `.d.ts` consumers strike it through. */
function deprecationComment(note: string | undefined): string {
  if (!note) return "";
  return `    /** @deprecated ${note.replaceAll("*/", "*\\/")} */\n`;
}
/** Emit a separate factory for each domain; method signatures retain contract operation IDs. */
export function renderDomain(
  domain: string,
  operations: SdkOperation[],
): string {
  const name = domain.split("-").map((part) =>
    part.charAt(0).toUpperCase() + part.slice(1)
  ).join("");
  const selected = operations.filter((operation) =>
    operation.domain === domain && !operation.excluded
  );
  return `${banner}import { callOperation, type ApiArgs, type ApiConfig, type ApiResult } from "./client.ts";

/** Typed REST operations in the ${domain} domain. */
export function create${name}Api(config: ApiConfig) {
  return {
${
    selected.map(({ id, ...descriptor }) =>
      `${
        deprecationComment(descriptor.deprecated)
      }    ${id}: (...args: ApiArgs<${
        JSON.stringify(id)
      }>): Promise<ApiResult<${
        JSON.stringify(id)
      }, ${descriptor.raw}>> => callOperation<${
        JSON.stringify(id)
      }, ${descriptor.raw}>(config, ${
        JSON.stringify({
          route: descriptor.route,
          method: descriptor.method,
          parameters: descriptor.parameters.map((
            { name, in: location, required, style, explode },
          ) => ({
            name,
            in: location,
            ...(required === undefined ? {} : { required }),
            ...(style === undefined ? {} : { style }),
            ...(explode === undefined ? {} : { explode }),
          })),
          bodyRequired: descriptor.bodyRequired,
          media: descriptor.media,
          raw: descriptor.raw,
          emptyStatuses: descriptor.emptyStatuses,
          ...(descriptor.responseMedia
            ? { responseMedia: descriptor.responseMedia }
            : {}),
          ...(descriptor.nullQueryDefaults
            ? { nullQueryDefaults: descriptor.nullQueryDefaults }
            : {}),
        })
      }, args[0], args[1]),`
    ).join("\n")
  }
  };
}
`;
}
function digest(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>).then(
    (hash) =>
      [...new Uint8Array(hash)].map((byte) =>
        byte.toString(16).padStart(2, "0")
      ).join(""),
  );
}
/** Deterministic output map, shared by generation and the CI drift check. */
export async function generate(
  document: KitDocument,
): Promise<Map<string, string>> {
  const operations = collectOperations(document);
  const paths = structuredClone(document.paths);
  for (
    const [path, item] of Object.entries(
      document["x-veryfront-internal"]?.paths ?? {},
    )
  ) {
    paths[path] = { ...paths[path], ...item };
  }
  const types = astToString(
    await openapiTS({ ...document, paths } as Parameters<typeof openapiTS>[0]),
  );
  const output = new Map<string, string>([[
    "contract/api.generated.ts",
    banner + types,
  ]]);
  const domains = [
    ...new Set(
      operations.filter((op) => !op.internal && !op.excluded).map((op) =>
        op.domain
      ),
    ),
  ].sort((a, b) => a.localeCompare(b, "en"));
  for (const domain of domains) {
    output.set(
      `${domain}.generated.ts`,
      renderDomain(domain, operations.filter((op) => !op.internal)),
    );
  }
  output.set(
    "internal.generated.ts",
    renderDomain(
      "internal",
      operations.filter((op) => op.internal).map((op) => ({
        ...op,
        domain: "internal",
      })),
    ),
  );
  output.set(
    "coverage.generated.json",
    JSON.stringify(
      operations.map((op) => ({
        operationId: op.id,
        domain: op.domain,
        internal: op.internal,
        ...(op.excluded
          ? { excluded: op.excluded }
          : { module: op.internal ? "internal" : op.domain }),
      })),
      null,
      2,
    ) + "\n",
  );
  for (const [path, source] of output) {
    if (!path.endsWith(".ts")) continue;
    // Deno's formatter first normalizes printer-produced union arrays, then
    // lays out the normalized syntax. Emit the canonical layout checked by fmt.
    let canonical = source;
    for (let pass = 0; pass < 2; pass++) {
      const formatted = await new Deno.Command(Deno.execPath(), {
        args: ["fmt", "--ext=ts", "-"],
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      const writer = formatted.stdin.getWriter();
      await writer.write(new TextEncoder().encode(canonical));
      await writer.close();
      const result = await formatted.output();
      if (!result.success) {
        throw new Error(
          `Cannot format ${path}: ${new TextDecoder().decode(result.stderr)}`,
        );
      }
      canonical = new TextDecoder().decode(result.stdout);
    }
    output.set(path, canonical);
  }
  return output;
}
if (import.meta.main) {
  const directory = new URL("../src/api/", import.meta.url);
  const bytes = await Deno.readFile(
    new URL("contract/openapi.sdk.json", directory),
  );
  const pin = JSON.parse(
    await Deno.readTextFile(new URL("contract/pin.json", directory)),
  );
  if (await digest(bytes) !== pin.sha256) {
    throw new Error("SDK kit pin hash mismatch");
  }
  const output = await generate(JSON.parse(new TextDecoder().decode(bytes)));
  const expected = new Set(output.keys());
  for await (const entry of Deno.readDir(directory)) {
    if (entry.name.endsWith(".generated.ts") && !expected.has(entry.name)) {
      throw new Error(
        `Obsolete SDK module: ${entry.name}; remove it and regenerate`,
      );
    }
  }
  for (const [path, source] of output) {
    const destination = new URL(path, directory);
    if (Deno.args.includes("--check")) {
      let actual: string | undefined;
      try {
        actual = await Deno.readTextFile(destination);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      if (actual !== source) {
        throw new Error(
          `SDK drift: ${path}; run deno task contracts:api:generate`,
        );
      }
    } else await Deno.writeTextFile(destination, source);
  }
  console.log(
    `SDK coverage: ${
      collectOperations(JSON.parse(new TextDecoder().decode(bytes))).length
    } operations accounted for`,
  );
}
