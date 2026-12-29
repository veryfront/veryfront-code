import { chainPrivatePromise } from "#veryfront/security/private-promise.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import {
  privateByteLength,
  PrivateUint8Array,
  setPrivateBytes,
} from "#veryfront/security/private-bytes.ts";
import { createPrivateTextDecoder } from "#veryfront/security/private-text.ts";
import { cancelPrivateStream, getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
const apply = Reflect.apply;
const parseJson = JSON.parse;
const responseBody = Object.getOwnPropertyDescriptor(Response.prototype, "body")!.get!;
const responseOk = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;

export async function readBoundedJson(response: Response, maximum: number): Promise<unknown> {
  const body: ReadableStream<Uint8Array> | null = apply(responseBody, response, []);
  if (!apply(responseOk, response, []) || !body) {
    if (body) await chainPrivatePromise(cancelPrivateStream(body), () => {}, () => {});
    throw new Error("Managed recovery authority request failed");
  }
  const reader = getPrivateStreamReader(body);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += privateByteLength(result.value);
      if (size > maximum) throw new Error("Managed recovery authority response exceeds its bound");
      pushPrivateArray(chunks, result.value);
    }
    const bytes = new PrivateUint8Array(size);
    let offset = 0;
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!;
      setPrivateBytes(bytes, chunk, offset);
      offset += privateByteLength(chunk);
    }
    return parseJson(createPrivateTextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally {
    await chainPrivatePromise(reader.cancel(), () => {}, () => {});
    reader.releaseLock();
  }
}
