import {
  copyFixedUint8ArrayWithinLimit,
} from "#veryfront/platform/adapters/bounded-text-reader.ts";
import {
  isNativeErrorWithoutHooks,
  readNativeErrorNameWithoutHooks,
} from "#veryfront/platform/compat/error-introspection.ts";
import { MAX_SERVABLE_MODULE_SOURCE_BYTES } from "./module-limits.ts";

export type ExactModuleSourceReader = (
  path: string,
  byteLimit: number,
) => Promise<Uint8Array>;

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const textDecoderDecode = TextDecoder.prototype.decode;

function isNativeRangeError(value: unknown): boolean {
  return isNativeErrorWithoutHooks(value) &&
    readNativeErrorNameWithoutHooks(value) === "RangeError";
}

/** The source is too large or is not UTF-8, so the module server never serves it. */
export class UnservableModuleSourceError extends Error {
  override readonly name = "UnservableModuleSourceError";
}

/** Read a module source, and report one that can never be served as its own error. */
export async function readServableModuleSource(
  readWithinLimit: ExactModuleSourceReader | undefined,
  path: string,
): Promise<string> {
  if (typeof readWithinLimit !== "function") {
    throw new TypeError("Module source requires an exact bounded byte reader");
  }
  let isRead = false;
  try {
    return await readBoundedModuleSource(async (file, byteLimit) => {
      const bytes = await readWithinLimit(file, byteLimit);
      isRead = true;
      return bytes;
    }, path);
  } catch (cause) {
    // After a successful read, only the size and the encoding are checked.
    if (!isRead && !isNativeRangeError(cause)) throw cause;
    throw new UnservableModuleSourceError("Module source can't be served", { cause });
  }
}

/**
 * Read one module source through an exact byte-boundary and decode it as strict
 * UTF-8. Callers must provide the secured exact reader;
 * an unbounded compatibility read is never accepted.
 */
export async function readBoundedModuleSource(
  readWithinLimit: ExactModuleSourceReader | undefined,
  path: string,
  maxBytes = MAX_SERVABLE_MODULE_SOURCE_BYTES,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("Module source maxBytes must be a positive safe integer");
  }
  if (typeof readWithinLimit !== "function") {
    throw new TypeError("Module source requires an exact bounded byte reader");
  }

  let bytes: Uint8Array;
  try {
    bytes = copyFixedUint8ArrayWithinLimit(
      await readWithinLimit(path, maxBytes),
      maxBytes,
      "Module source",
    );
  } catch (cause) {
    if (isNativeRangeError(cause)) {
      throw new RangeError(`Module source exceeds ${maxBytes} bytes`, { cause });
    }
    throw cause;
  }

  try {
    return Reflect.apply(textDecoderDecode, strictUtf8Decoder, [bytes]) as string;
  } catch (cause) {
    throw new TypeError("Module source must contain valid UTF-8", { cause });
  }
}
