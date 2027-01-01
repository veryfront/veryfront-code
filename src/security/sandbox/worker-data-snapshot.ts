import { isDataControlResult, toDataControlResult } from "#veryfront/data/helpers.ts";
import type { SerializedDataResult } from "./worker-types.ts";
import {
  arrayElement,
  byteLengthOf,
  type DataRecord,
  defineDataProperty,
  encodeUtf8,
  invalidWorkerRequest,
  MAX_WORKER_HEADER_UTF8_BYTES,
  MAX_WORKER_URL_CHARS,
  MAX_WORKER_VALUE_CHARS,
  readDataProperty,
  readOptionalDataProperty,
  requireDenseArray,
  requirePlainDataRecord,
  requireRecordShape,
  requireString,
  snapshotOptionalString,
  snapshotStringRecord,
} from "./worker-request-validation.ts";

const isArray = Array.isArray;
const NativeArray = Array;
const NativeString = String;
const NativeTypeError = TypeError;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;

const MAX_WORKER_DATA_DEPTH = 64;
const MAX_WORKER_DATA_NODES = 100_000;
const MAX_WORKER_DATA_UTF8_BYTES = 16 * 1024 * 1024;

export interface DataSnapshotBudget {
  nodes: number;
  utf8Bytes: number;
}

function consumeDataBudget(
  budget: DataSnapshotBudget,
  value: string,
): void {
  budget.nodes++;
  budget.utf8Bytes += byteLengthOf(encodeUtf8(value));
  if (
    budget.nodes > MAX_WORKER_DATA_NODES ||
    budget.utf8Bytes > MAX_WORKER_DATA_UTF8_BYTES
  ) {
    invalidWorkerRequest("render data");
  }
}

function snapshotStructuredDataArray(
  value: unknown,
  budget: DataSnapshotBudget,
  depth: number,
): unknown[] {
  const input = requireDenseArray(
    value,
    "render data",
    MAX_WORKER_DATA_NODES,
  );
  budget.nodes++;
  if (budget.nodes > MAX_WORKER_DATA_NODES) {
    return invalidWorkerRequest("render data");
  }
  const output = new NativeArray<unknown>(input.length);
  for (let index = 0; index < input.length; index++) {
    defineDataProperty(
      output,
      NativeString(index),
      snapshotStructuredData(
        arrayElement(input, index, "render data"),
        budget,
        depth + 1,
      ),
    );
  }
  return output;
}

function snapshotStructuredData(
  value: unknown,
  budget: DataSnapshotBudget,
  depth = 0,
): unknown {
  if (depth > MAX_WORKER_DATA_DEPTH) {
    return invalidWorkerRequest("render data");
  }
  if (value === null || typeof value === "boolean") {
    budget.nodes++;
    if (budget.nodes > MAX_WORKER_DATA_NODES) {
      return invalidWorkerRequest("render data");
    }
    return value;
  }
  if (typeof value === "string") {
    consumeDataBudget(budget, value);
    return value;
  }
  if (typeof value === "number") {
    budget.nodes++;
    if (
      budget.nodes > MAX_WORKER_DATA_NODES ||
      !numberIsFinite(value)
    ) {
      return invalidWorkerRequest("render data");
    }
    return value;
  }
  if (isArray(value)) return snapshotStructuredDataArray(value, budget, depth);
  if (typeof value !== "object") {
    return invalidWorkerRequest("render data");
  }

  const { record, keys } = requirePlainDataRecord(
    value,
    "render data",
    MAX_WORKER_DATA_NODES,
  );
  budget.nodes++;
  if (budget.nodes > MAX_WORKER_DATA_NODES) {
    return invalidWorkerRequest("render data");
  }
  const output: Record<string, unknown> = {};
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    consumeDataBudget(budget, key);
    defineDataProperty(
      output,
      key,
      snapshotStructuredData(
        readDataProperty(record, key),
        budget,
        depth + 1,
      ),
    );
  }
  return output;
}

export function snapshotStructuredDataRecord(
  value: unknown,
  budget: DataSnapshotBudget,
): Record<string, unknown> {
  const snapshot = snapshotStructuredData(value, budget);
  if (
    snapshot === null ||
    typeof snapshot !== "object" ||
    isArray(snapshot)
  ) {
    return invalidWorkerRequest("render data");
  }
  return snapshot as Record<string, unknown>;
}

function invalidIsolatedDataResult(): never {
  throw new NativeTypeError("Invalid isolated data result");
}

const MAX_WORKER_RESPONSE_METADATA_ENTRIES = 64;

function snapshotDataResponseHeaders(value: unknown): Record<string, string> {
  return snapshotStringRecord(
    value,
    "data result headers",
    false,
    MAX_WORKER_HEADER_UTF8_BYTES,
    MAX_WORKER_RESPONSE_METADATA_ENTRIES * 2,
  );
}

type DataResponseCookie = NonNullable<SerializedDataResult["cookies"]>[number];

function snapshotCookieOptionalStrings(record: DataRecord, cookie: DataResponseCookie): void {
  const domain = snapshotOptionalString(record, "domain", MAX_WORKER_VALUE_CHARS);
  const path = snapshotOptionalString(record, "path", MAX_WORKER_VALUE_CHARS);
  const expires = snapshotOptionalString(record, "expires", MAX_WORKER_VALUE_CHARS);
  const sameSite = snapshotOptionalString(record, "sameSite", 6);
  if (domain !== undefined) cookie.domain = domain;
  if (path !== undefined) cookie.path = path;
  if (expires !== undefined) cookie.expires = expires;
  if (sameSite !== undefined) {
    if (sameSite !== "lax" && sameSite !== "strict" && sameSite !== "none") {
      return invalidIsolatedDataResult();
    }
    cookie.sameSite = sameSite;
  }
}

function snapshotCookieOptionFlags(record: DataRecord, cookie: DataResponseCookie): void {
  const maxAge = readOptionalDataProperty(record, "maxAge");
  if (maxAge.present && maxAge.value !== undefined) {
    if (typeof maxAge.value !== "number" || !numberIsSafeInteger(maxAge.value)) {
      return invalidIsolatedDataResult();
    }
    cookie.maxAge = maxAge.value;
  }
  for (const key of ["httpOnly", "secure"] as const) {
    const field = readOptionalDataProperty(record, key);
    if (field.present && field.value !== undefined) {
      if (typeof field.value !== "boolean") return invalidIsolatedDataResult();
      cookie[key] = field.value;
    }
  }
}

function snapshotDataResponseCookies(
  value: unknown,
): NonNullable<SerializedDataResult["cookies"]> {
  const input = requireDenseArray(
    value,
    "data result cookies",
    MAX_WORKER_RESPONSE_METADATA_ENTRIES,
  );
  const output = new NativeArray<NonNullable<SerializedDataResult["cookies"]>[number]>(
    input.length,
  );
  const optional = [
    "domain",
    "path",
    "expires",
    "maxAge",
    "httpOnly",
    "secure",
    "sameSite",
  ] as const;

  for (let index = 0; index < input.length; index++) {
    const record = requireRecordShape(
      arrayElement(input, index, "data result cookies"),
      ["name", "value"],
      optional,
      "data result cookie",
    );
    const cookie: NonNullable<SerializedDataResult["cookies"]>[number] = {
      name: requireString(readDataProperty(record, "name"), "data result cookie name"),
      value: requireString(readDataProperty(record, "value"), "data result cookie value"),
    };

    snapshotCookieOptionalStrings(record, cookie);
    snapshotCookieOptionFlags(record, cookie);
    defineDataProperty(output, NativeString(index), cookie);
  }

  return output;
}

type OptionalWorkerDataField = ReturnType<typeof readOptionalDataProperty>;

function snapshotDataResponseRedirect(
  value: unknown,
): NonNullable<SerializedDataResult["redirect"]> {
  const { record: redirectRecord } = requirePlainDataRecord(
    value,
    "data result redirect",
  );
  const destinationField = readOptionalDataProperty(
    redirectRecord,
    "destination",
  );
  if (!destinationField.present) return invalidIsolatedDataResult();
  const destination = requireString(
    destinationField.value,
    "data result redirect destination",
    MAX_WORKER_URL_CHARS,
    true,
  );
  const permanent = readOptionalDataProperty(redirectRecord, "permanent");
  const hasPermanent = permanent.present && permanent.value !== undefined;
  if (hasPermanent && typeof permanent.value !== "boolean") {
    return invalidIsolatedDataResult();
  }
  return {
    destination,
    ...(hasPermanent ? { permanent: permanent.value as boolean } : {}),
  };
}

function appendDataResultContent(
  normalized: Record<string, unknown>,
  rawProps: OptionalWorkerDataField,
  normalizedNotFound: boolean | undefined,
  rawRevalidate: OptionalWorkerDataField,
): void {
  let normalizedRevalidate: number | false | undefined;
  if (rawRevalidate.present && rawRevalidate.value !== undefined) {
    if (
      rawRevalidate.value !== false &&
      (typeof rawRevalidate.value !== "number" || !numberIsFinite(rawRevalidate.value) ||
        rawRevalidate.value < 0)
    ) return invalidIsolatedDataResult();
    normalizedRevalidate = rawRevalidate.value as number | false;
  }
  if (rawProps.present && rawProps.value !== undefined) {
    defineDataProperty(normalized, "props", rawProps.value);
  }
  if (normalizedNotFound !== undefined) {
    defineDataProperty(normalized, "notFound", normalizedNotFound);
  }
  if (normalizedRevalidate !== undefined) {
    defineDataProperty(normalized, "revalidate", normalizedRevalidate);
  }
}

export function snapshotDataResultForBoundary(value: unknown): SerializedDataResult {
  try {
    // `redirect()` and `notFound()` brand their result with a hidden symbol,
    // which the strict record check below would reject. Drop it here, so a
    // returned control result crosses the boundary like a thrown one.
    const { record: result } = requirePlainDataRecord(
      isDataControlResult(value) ? toDataControlResult(value) : value,
      "data result",
    );
    const rawProps = readOptionalDataProperty(result, "props");
    const rawRedirect = readOptionalDataProperty(result, "redirect");
    const rawNotFound = readOptionalDataProperty(result, "notFound");
    const rawRevalidate = readOptionalDataProperty(result, "revalidate");
    const rawHeaders = readOptionalDataProperty(result, "headers");
    const rawCookies = readOptionalDataProperty(result, "cookies");
    const hasRedirect = rawRedirect.present && rawRedirect.value !== undefined;
    const hasNotFound = rawNotFound.present && rawNotFound.value !== undefined;
    const hasHeaders = rawHeaders.present && rawHeaders.value !== undefined;
    const hasCookies = rawCookies.present && rawCookies.value !== undefined;

    const normalizedRedirect = hasRedirect
      ? snapshotDataResponseRedirect(rawRedirect.value)
      : undefined;

    if (hasNotFound && typeof rawNotFound.value !== "boolean") {
      return invalidIsolatedDataResult();
    }
    const normalizedNotFound = hasNotFound ? rawNotFound.value as boolean : undefined;

    const normalized: Record<string, unknown> = {};
    if (normalizedRedirect) {
      defineDataProperty(normalized, "redirect", normalizedRedirect);
    } else if (normalizedNotFound === true) {
      defineDataProperty(normalized, "notFound", true);
    } else {
      appendDataResultContent(normalized, rawProps, normalizedNotFound, rawRevalidate);
    }
    if (hasHeaders) {
      defineDataProperty(
        normalized,
        "headers",
        snapshotDataResponseHeaders(rawHeaders.value),
      );
    }
    if (hasCookies) {
      defineDataProperty(
        normalized,
        "cookies",
        snapshotDataResponseCookies(rawCookies.value),
      );
    }
    const budget: DataSnapshotBudget = { nodes: 0, utf8Bytes: 0 };
    return snapshotStructuredDataRecord(normalized, budget) as SerializedDataResult;
  } catch {
    return invalidIsolatedDataResult();
  }
}
