import { createError, toError } from "#veryfront/errors";
import { describeUnreachableAttachmentUrl } from "../../agent/runtime/attachment-reachability.ts";

interface FileInputPart {
  readonly url: string;
  readonly mediaType: string;
  readonly filename?: string;
}

/**
 * The base name of a file part's filename, or `undefined` when none is usable.
 * Requests and errors leave the machine, so a local path must not.
 */
export function fileInputBaseName(filename: string | undefined): string | undefined {
  // A Windows drive-relative name such as `C:report.pdf` is a path too.
  const name = filename?.split(/[/\\]/).pop()?.replace(/^[A-Za-z]:/, "");
  return name && name !== "." && name !== ".." ? name : undefined;
}

// A MIME type without parameters. Anything else is not echoed into errors.
const MEDIA_TYPE = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;

function describeFileInput({ filename, mediaType }: FileInputPart): string {
  const name = fileInputBaseName(filename);
  // An input without a declared media type, such as a Decisions image, names none.
  if (mediaType === "") return `file input${name ? ` ${JSON.stringify(name)}` : ""}`;
  const type = MEDIA_TYPE.test(mediaType) ? mediaType : "invalid media type";
  return `file input${name ? ` ${JSON.stringify(name)}` : ""} (${type})`;
}

// `image/jpg` is a common non-standard alias for `image/jpeg`.
function canonicalMediaType(mediaType: string): string {
  const type = mediaType.toLowerCase();
  return type === "image/jpg" ? "image/jpeg" : type;
}

function fileInputError(message: string): TypeError {
  return toError(createError({ type: "config", message }), TypeError);
}

/** Whether a prompt part is an image. MIME types compare case-insensitively. */
export function isImageFileInput(
  part: { readonly type: string; readonly mediaType: string },
): boolean {
  return part.type === "image" || part.mediaType.toLowerCase().startsWith("image/");
}

/** Whether a prompt carries a non-image file in a user message. */
export function promptHasDocumentInput(prompt: unknown): boolean {
  if (!Array.isArray(prompt)) return false;
  return prompt.some((message) =>
    message?.role === "user" && Array.isArray(message.content) &&
    message.content.some((part: { type?: unknown; mediaType?: unknown } | null) =>
      (part?.type === "file" || part?.type === "image") &&
      typeof part.mediaType === "string" &&
      !isImageFileInput(part as { type: string; mediaType: string })
    )
  );
}

/** Whether a base URL is OpenAI's own API. No base URL means the default, which is. */
export function isOpenAIBaseURL(baseURL: string | undefined): boolean {
  if (!baseURL) return true;
  if (!URL.canParse(baseURL)) return false;
  const hostname = new URL(baseURL).hostname.toLowerCase();
  return hostname === "api.openai.com" || hostname.endsWith(".api.openai.com");
}

/**
 * Whether an OpenAI-wire provider serves document input on Responses, so the
 * `auto` transport may move a request with a document there. Mistral and
 * generic compatible servers do not, and keep the local Chat Completions error.
 * An `openai` provider on a custom base URL is a compatible server too.
 */
export function routesOpenAIDocumentInputToResponses(
  providerName: string | undefined,
  baseURL?: string,
): boolean {
  if (providerName === "veryfront-cloud") return true;
  return providerName === "openai" && isOpenAIBaseURL(baseURL);
}

/** Error for a file part that a provider transport cannot send. */
export function unsupportedFileInputError(
  transport: string,
  part: FileInputPart,
  remedy: string,
): TypeError {
  return fileInputError(`${transport} does not support ${describeFileInput(part)}. ${remedy}`);
}

/**
 * Read the base64 payload of an inline `data:` file part.
 * Returns `undefined` for remote URLs. MIME types compare case-insensitively.
 */
export function readInlineFileData(part: FileInputPart): string | undefined {
  // URL schemes are case-insensitive, so `DATA:` is inline data too.
  if (!/^data:/i.test(part.url)) return undefined;
  // RFC 2397 allows parameters, such as `;name=a.png`, before `;base64`.
  const match = /^data:([^;,]+)(?:;[^;,=]+=[^;,]*)*;base64,([A-Za-z0-9+/]*={0,2})$/i.exec(part.url);
  if (
    !match?.[2] || match[2].length % 4 !== 0 ||
    canonicalMediaType(match[1]!) !== canonicalMediaType(part.mediaType)
  ) {
    throw fileInputError(
      `Inline ${describeFileInput(part)} must be base64 data with a matching MIME type`,
    );
  }
  return match[2];
}

/**
 * How a provider runtime treats file URLs on private-network or loopback hosts.
 *
 * The provider fetches a file URL from its own network, so by default such a
 * URL fails before inference. Set `allowPrivateNetworkUrls` only when the
 * provider endpoint runs on the network that serves those URLs.
 */
export interface RemoteFileUrlPolicy {
  readonly allowPrivateNetworkUrls?: boolean;
}

/**
 * The file URL policy a provider config selects. Only a literal `true` turns
 * the private-network check off.
 */
export function readRemoteFileUrlPolicy(
  config: { readonly allowPrivateNetworkFileUrls?: unknown },
): RemoteFileUrlPolicy {
  return { allowPrivateNetworkUrls: config.allowPrivateNetworkFileUrls === true };
}

/**
 * Throw when the provider could never fetch `url` from its own network.
 *
 * A URL that does not parse is no host at all, so it fails with its own error
 * whatever `policy` says, rather than being reported as a private host.
 */
export function assertProviderFetchableFileUrl(
  transport: string,
  part: FileInputPart,
  policy: RemoteFileUrlPolicy = {},
): void {
  if (!URL.canParse(part.url)) {
    throw unsupportedFileInputError(
      transport,
      part,
      "The file URL is not an absolute URL. Send an https URL or inline data, " +
        "for example with fileFromBytes.",
    );
  }
  if (policy.allowPrivateNetworkUrls === true) return;
  const reason = describeUnreachableAttachmentUrl(part.url);
  if (reason === undefined) return;
  throw fileInputError(
    `${transport} cannot send ${
      describeFileInput(part)
    } from a private-network or loopback host: ` +
      `${reason}. The provider fetches file URLs from its own network. Send the file as inline ` +
      `data, for example with fileFromBytes, or set allowPrivateNetworkFileUrls in the provider ` +
      `config when the provider endpoint runs on that network.`,
  );
}

/**
 * Return a remote file URL, or throw before inference. A local path or other
 * non-HTTP scheme must not reach the provider request, and neither must a URL
 * on a private-network or loopback host unless `policy` allows it.
 */
export function readRemoteFileUrl(
  transport: string,
  part: FileInputPart,
  policy: RemoteFileUrlPolicy = {},
): string {
  const protocol = URL.canParse(part.url) ? new URL(part.url).protocol : undefined;
  if (protocol !== "https:" && protocol !== "http:") {
    throw unsupportedFileInputError(
      transport,
      part,
      "Send an https URL or inline data, for example with fileFromBytes.",
    );
  }
  assertProviderFetchableFileUrl(transport, part, policy);
  return part.url;
}
