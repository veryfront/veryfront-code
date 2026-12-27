import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
type SafeParseResult<T> = { success: true; data: T } | {
  success: false;
  error: Error & { issues: unknown[] };
};
import { createFileSystem } from "veryfront/internal/platform";
import { dirname, normalize } from "veryfront/internal/platform/path";
import { withSpan } from "veryfront/internal/observability/otlp-setup";
import { INVALID_ARGUMENT } from "veryfront/errors";
import { cliLogger } from "#cli/utils";
import { parseArgsOrThrow } from "#cli/shared/args";
import {
  type ApiClient,
  createApiClient,
  resolveLinkedProjectConfigWithAuth,
} from "#cli/shared/config";
import type { ParsedArgs } from "#cli/shared/types";
import { printJson } from "../../shared/json-output.ts";
import { getBooleanArg, getStringArg } from "../../shared/parsed-args.ts";
import { getFileContent, listAllFiles } from "../pull/command.ts";

const MAIN_SOURCE = { type: "main" } as const;

type RemoteFileEntry = Awaited<ReturnType<typeof listAllFiles>>[number];

const getFilesListArgsSchema = defineSchema((v) =>
  v.object({
    projectSlug: v.string().optional(),
    projectDir: v.string().optional(),
    path: v.string().optional(),
    json: v.boolean().default(false),
    quiet: v.boolean().default(false),
  })
);

const FilesListArgsSchema = lazySchema(getFilesListArgsSchema);

const getFilesGetArgsSchema = defineSchema((v) =>
  v.object({
    projectSlug: v.string().optional(),
    projectDir: v.string().optional(),
    remotePath: v.string().min(1),
    output: v.string().optional(),
    json: v.boolean().default(false),
    quiet: v.boolean().default(false),
  })
);

const FilesGetArgsSchema = lazySchema(getFilesGetArgsSchema);

const getFilesPutArgsSchema = defineSchema((v) =>
  v.object({
    projectSlug: v.string().optional(),
    projectDir: v.string().optional(),
    remotePath: v.string().min(1),
    from: v.string().min(1),
    json: v.boolean().default(false),
    quiet: v.boolean().default(false),
  })
);

const FilesPutArgsSchema = lazySchema(getFilesPutArgsSchema);

const getFilesDeleteArgsSchema = defineSchema((v) =>
  v.object({
    projectSlug: v.string().optional(),
    projectDir: v.string().optional(),
    remotePath: v.string().min(1),
    json: v.boolean().default(false),
    quiet: v.boolean().default(false),
  })
);

const FilesDeleteArgsSchema = lazySchema(getFilesDeleteArgsSchema);

export type FilesListOptions = InferSchema<ReturnType<typeof getFilesListArgsSchema>>;
export type FilesGetOptions = InferSchema<ReturnType<typeof getFilesGetArgsSchema>>;
export type FilesPutOptions = InferSchema<ReturnType<typeof getFilesPutArgsSchema>>;
export type FilesDeleteOptions = InferSchema<ReturnType<typeof getFilesDeleteArgsSchema>>;

function showFilesUsage(): void {
  console.log(`
Veryfront Files

Usage:
  veryfront files list [options]
  veryfront files get <remote-path> [--output <local-file>] [options]
  veryfront files put <remote-path> --from <local-file> [options]
  veryfront files delete <remote-path> [options]

Subcommands:
  list     List project files
  get      Read a remote project file
  put      Upload a local file into the project files tree
  delete   Delete a remote project file
`);
}

function normalizeProjectFilePath(remotePath: string): string {
  const normalizedPath = normalize(remotePath).replace(/^\/+/, "");
  if (!normalizedPath || normalizedPath.startsWith("..") || normalizedPath.startsWith("/")) {
    throw INVALID_ARGUMENT.create({ detail: `Invalid remote file path: ${remotePath}` });
  }
  return normalizedPath;
}

export function parseFilesListArgs(
  args: ParsedArgs,
): SafeParseResult<FilesListOptions> {
  return FilesListArgsSchema.safeParse({
    projectSlug: getStringArg(args, "project", "p", "project-slug"),
    projectDir: getStringArg(args, "project-dir", "dir", "d"),
    path: getStringArg(args, "path"),
    json: getBooleanArg(args, "json", "j"),
    quiet: getBooleanArg(args, "quiet", "q"),
  }) as SafeParseResult<FilesListOptions>;
}

export function parseFilesGetArgs(
  args: ParsedArgs,
): SafeParseResult<FilesGetOptions> {
  return FilesGetArgsSchema.safeParse({
    projectSlug: getStringArg(args, "project", "p", "project-slug"),
    projectDir: getStringArg(args, "project-dir", "dir", "d"),
    remotePath: typeof args._[2] === "string" ? args._[2] : "",
    output: getStringArg(args, "output", "o"),
    json: getBooleanArg(args, "json", "j"),
    quiet: getBooleanArg(args, "quiet", "q"),
  }) as SafeParseResult<FilesGetOptions>;
}

export function parseFilesPutArgs(
  args: ParsedArgs,
): SafeParseResult<FilesPutOptions> {
  return FilesPutArgsSchema.safeParse({
    projectSlug: getStringArg(args, "project", "p", "project-slug"),
    projectDir: getStringArg(args, "project-dir", "dir", "d"),
    remotePath: typeof args._[2] === "string" ? args._[2] : "",
    from: getStringArg(args, "from") ?? "",
    json: getBooleanArg(args, "json", "j"),
    quiet: getBooleanArg(args, "quiet", "q"),
  }) as SafeParseResult<FilesPutOptions>;
}

export function parseFilesDeleteArgs(
  args: ParsedArgs,
): SafeParseResult<FilesDeleteOptions> {
  return FilesDeleteArgsSchema.safeParse({
    projectSlug: getStringArg(args, "project", "p", "project-slug"),
    projectDir: getStringArg(args, "project-dir", "dir", "d"),
    remotePath: typeof args._[2] === "string" ? args._[2] : "",
    json: getBooleanArg(args, "json", "j"),
    quiet: getBooleanArg(args, "quiet", "q"),
  }) as SafeParseResult<FilesDeleteOptions>;
}

type RemoteFileWriteDestination = { branch?: string; branchId?: string };
function assertValidWriteBranch(branch: string | undefined): void {
  if (branch === undefined) return;
  if (!branch || branch.trim() !== branch) {
    throw INVALID_ARGUMENT.create({
      detail: "Knowledge output branch must be non-empty and have no surrounding whitespace",
    });
  }
}

export function buildRemoteFileUrl(
  projectSlug: string,
  remotePath: string,
  destination?: RemoteFileWriteDestination,
): string {
  const normalizedPath = normalizeProjectFilePath(remotePath);
  const url = `/projects/${projectSlug}/files/${encodeURIComponent(normalizedPath)}`;
  assertValidWriteBranch(destination?.branch);
  assertValidWriteBranch(destination?.branchId);
  if (destination?.branch !== undefined) {
    return `${url}?${new URLSearchParams({ ref: `branch:${destination.branch}` })}`;
  }
  if (destination?.branchId !== undefined) {
    return `${url}?${new URLSearchParams({ branch_id: destination.branchId })}`;
  }
  return url;
}

export async function listRemoteFiles(
  client: ApiClient,
  projectSlug: string,
  options: Pick<FilesListOptions, "path"> = {},
): Promise<RemoteFileEntry[]> {
  const files = await listAllFiles(client, projectSlug, MAIN_SOURCE);
  if (!options.path) return files;
  return files.filter((file) => file.path.startsWith(options.path!));
}

export async function getRemoteFile(
  client: ApiClient,
  projectSlug: string,
  remotePath: string,
): Promise<string> {
  return getFileContent(client, projectSlug, normalizeProjectFilePath(remotePath), MAIN_SOURCE);
}

/** A guard for a file write: the path must still be absent, or still at this version. */
export type RemoteFileWriteExpectation = { absent: true } | { versionId: string };

/** Reads a file at its exact path; `undefined` when it does not exist. Binary content reads as `""`. */
export async function readRemoteFileIfExists(
  client: ApiClient,
  projectSlug: string,
  remotePath: string,
  destination?: RemoteFileWriteDestination,
  signal?: AbortSignal,
): Promise<{ content: string; versionId?: string } | undefined> {
  const params: Record<string, string> = { exact_path: "true" };
  if (destination?.branch !== undefined) params.ref = `branch:${destination.branch}`;
  else if (destination?.branchId !== undefined) params.branch_id = destination.branchId;
  try {
    const file = await client.get<{ content?: unknown; version_id?: unknown }>(
      `/projects/${projectSlug}/files/${encodeURIComponent(normalizeProjectFilePath(remotePath))}`,
      params,
      signal ? { signal } : undefined,
    );
    return {
      content: typeof file.content === "string" ? file.content : "",
      ...(typeof file.version_id === "string" ? { versionId: file.version_id } : {}),
    };
  } catch (error) {
    if (error && typeof error === "object" && "status" in error && error.status === 404) {
      return undefined;
    }
    throw error;
  }
}

export interface PublishedFileReceipt {
  path: string;
  file_id?: string;
  version_id?: string;
  checksum?: string;
}

export async function putRemoteFileFromLocal(
  client: ApiClient,
  projectSlug: string,
  remotePath: string,
  localPath: string,
  signal?: AbortSignal,
  destination?: RemoteFileWriteDestination,
  metadata?: Record<string, unknown>,
  expected?: RemoteFileWriteExpectation,
): Promise<PublishedFileReceipt> {
  const destinationUrl = buildRemoteFileUrl(projectSlug, remotePath, destination);
  const fs = createFileSystem();
  signal?.throwIfAborted();
  const content = await fs.readTextFile(localPath);
  signal?.throwIfAborted();
  // A retried guarded write would see its own committed version and report a conflict.
  // The API answers the file ID as `id`; older versions only sent `file_id`.
  const result = await client.put<PublishedFileReceipt & { id?: string }>(destinationUrl, {
    content,
    ...(metadata ? { metadata } : {}),
    ...(expected && "absent" in expected ? { expected_absent: true } : {}),
    ...(expected && "versionId" in expected ? { required_version_id: expected.versionId } : {}),
  }, signal || expected ? { ...(signal ? { signal } : {}), retryPolicy: "none" } : undefined);
  signal?.throwIfAborted();
  const fileId = result.id ?? result.file_id;
  return {
    path: result.path ?? normalizeProjectFilePath(remotePath),
    ...(fileId ? { file_id: fileId } : {}),
    ...(result.version_id ? { version_id: result.version_id } : {}),
    ...(result.checksum ? { checksum: result.checksum } : {}),
  };
}

export async function deleteRemoteFile(
  client: ApiClient,
  projectSlug: string,
  remotePath: string,
  destination?: RemoteFileWriteDestination,
  expected?: { versionId: string },
): Promise<void> {
  const url = buildRemoteFileUrl(projectSlug, remotePath, destination);
  if (!expected) {
    await client.delete(url);
    return;
  }
  // The content API guards a delete with expected_version_id and answers 409
  // when the file has moved on, so a caller that read the file first never
  // deletes a write that landed after its read.
  const separator = url.includes("?") ? "&" : "?";
  const guard = new URLSearchParams({ expected_version_id: expected.versionId });
  await client.delete(`${url}${separator}${guard}`);
}

export async function filesCommand(args: ParsedArgs): Promise<void> {
  const subcommand = typeof args._[1] === "string" ? args._[1] : undefined;

  if (!subcommand || subcommand === "help") {
    showFilesUsage();
    return;
  }

  await withSpan("cli.command.files", async () => {
    switch (subcommand) {
      case "list": {
        const options = parseArgsOrThrow(parseFilesListArgs, "files list", args);
        const config = await resolveLinkedProjectConfigWithAuth(
          options.projectDir,
          options.projectSlug,
        );

        const client = createApiClient(config);
        const files = await listRemoteFiles(client, config.projectSlug, options);

        if (options.json) {
          printJson(files);
          return;
        }

        if (!files.length) {
          cliLogger.info("No files found.");
          cliLogger.info("  Push files with: veryfront push");
          return;
        }

        for (const file of files) {
          console.log(file.path);
        }
        return;
      }

      case "get": {
        const options = parseArgsOrThrow(parseFilesGetArgs, "files get", args);
        const config = await resolveLinkedProjectConfigWithAuth(
          options.projectDir,
          options.projectSlug,
        );

        const client = createApiClient(config);
        const content = await getRemoteFile(client, config.projectSlug, options.remotePath);

        if (options.output) {
          const fs = createFileSystem();
          await fs.mkdir(dirname(options.output), { recursive: true });
          await fs.writeTextFile(options.output, content);
          if (options.json) {
            printJson({
              path: normalizeProjectFilePath(options.remotePath),
              output: options.output,
            });
            return;
          }
          if (!options.quiet) {
            cliLogger.info(
              `Downloaded ${normalizeProjectFilePath(options.remotePath)} -> ${options.output}`,
            );
          }
          return;
        }

        if (options.json) {
          printJson({ path: normalizeProjectFilePath(options.remotePath), content });
          return;
        }

        console.log(content);
        return;
      }

      case "put": {
        const options = parseArgsOrThrow(parseFilesPutArgs, "files put", args);
        const config = await resolveLinkedProjectConfigWithAuth(
          options.projectDir,
          options.projectSlug,
        );

        const client = createApiClient(config);
        const result = await putRemoteFileFromLocal(
          client,
          config.projectSlug,
          options.remotePath,
          options.from,
        );

        if (options.json) {
          printJson(result);
          return;
        }

        if (!options.quiet) {
          cliLogger.info(`Uploaded ${options.from} -> ${result.path}`);
        }
        return;
      }

      case "delete":
      case "rm": {
        const options = parseArgsOrThrow(parseFilesDeleteArgs, "files delete", args);
        const config = await resolveLinkedProjectConfigWithAuth(
          options.projectDir,
          options.projectSlug,
        );

        const client = createApiClient(config);
        await deleteRemoteFile(client, config.projectSlug, options.remotePath);

        if (options.json) {
          printJson({ success: true, path: normalizeProjectFilePath(options.remotePath) });
          return;
        }

        if (!options.quiet) {
          cliLogger.info(`Deleted ${normalizeProjectFilePath(options.remotePath)}`);
        }
        return;
      }

      default:
        showFilesUsage();
    }
  });
}
