import { getNonEmptyStringField, isRecord } from "./part-field-access.ts";

/** Keep only the API's measured attachment size, in input tokens. */
export function attachmentTokenEstimate(part: unknown): { estimatedTokens?: number } {
  if (!isRecord(part) || !Object.hasOwn(part, "estimatedTokens")) return {};
  const estimate = part.estimatedTokens;
  return typeof estimate === "number" && Number.isSafeInteger(estimate) && estimate >= 0
    ? { estimatedTokens: estimate }
    : {};
}

export function getFilePart(part: unknown): {
  type: "file" | "image";
  mediaType: string;
  data: string;
  url: string;
  filename?: string;
  uploadId?: string;
  uploadPath?: string;
  estimatedTokens?: number;
} | null {
  if (!isRecord(part) || (part.type !== "file" && part.type !== "image")) {
    return null;
  }

  const mediaType = getNonEmptyStringField(part, "mediaType") ??
    getNonEmptyStringField(part, "media_type");
  const url = getNonEmptyStringField(part, "url");
  if (!mediaType || !url) {
    return null;
  }

  const filename = getNonEmptyStringField(part, "filename");
  const uploadId = getNonEmptyStringField(part, "uploadId") ??
    getNonEmptyStringField(part, "upload_id");
  const uploadPath = getNonEmptyStringField(part, "uploadPath") ??
    getNonEmptyStringField(part, "upload_path");

  return {
    type: part.type === "image" ? "image" : "file",
    mediaType,
    data: url,
    url,
    ...(filename ? { filename } : {}),
    ...(uploadId ? { uploadId } : {}),
    ...(uploadPath ? { uploadPath } : {}),
    ...attachmentTokenEstimate(part),
  };
}
