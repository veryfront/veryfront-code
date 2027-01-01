import { CommonArgs, createArgParser, parseArgsOrThrow } from "#cli/shared/args";
import { createApiClient, resolveLinkedProjectConfigWithAuth } from "#cli/shared/config";
import { projectApiReference } from "#cli/shared/project-resolution";
import type { ParsedArgs } from "#cli/shared/types";
import { cliLogger, registerTerminationSignals } from "#cli/utils";
import { defineError, INVALID_ARGUMENT } from "veryfront/errors";
import { createFileSystem } from "veryfront/internal/platform";
import { dirname } from "veryfront/internal/platform/path";
import { defineSchema, lazySchema } from "veryfront/schemas";
import { createSuccessEnvelope, outputJson } from "../../shared/json-output.ts";

const EXPORT_INTERRUPTED = defineError({
  slug: "knowledge-export-interrupted",
  category: "RUNTIME",
  status: 499,
  title: "Knowledge export interrupted",
  exitCode: 130,
});

const parseExport = createArgParser(
  lazySchema(defineSchema((v) =>
    v.object({
      projectSlug: v.string().optional(),
      projectDir: v.string().optional(),
      output: v.string(),
      json: v.boolean().default(false),
      quiet: v.boolean().default(false),
    })
  )),
  {
    projectSlug: CommonArgs.projectSlug,
    projectDir: CommonArgs.projectDir,
    output: CommonArgs.output,
    json: CommonArgs.json,
    quiet: CommonArgs.quiet,
  },
  { rejectUnknown: true },
);

const fs = createFileSystem();
const writeArchive = fs.writeFileStreamAtomic;

export async function exportKnowledge(args: ParsedArgs): Promise<void> {
  if (args._.length !== 2 || (args.output === undefined && args.o === undefined)) {
    throw INVALID_ARGUMENT.create({ detail: "Usage: veryfront knowledge export --output <file>" });
  }
  const options = parseArgsOrThrow(parseExport, "knowledge export", args);
  const config = await resolveLinkedProjectConfigWithAuth(options.projectDir, options.projectSlug);
  const project = options.projectSlug ?? projectApiReference(config);
  const client = createApiClient(config);
  if (!client.getStream || !writeArchive) throw new Error("Streaming downloads are unavailable");

  const controller = new AbortController();
  const { signal } = controller;
  const dispose = registerTerminationSignals(() => controller.abort());
  try {
    const stream = await client.getStream(
      `/projects/${encodeURIComponent(project)}/knowledge/export`,
      { accept: "application/x-tar", signal, retryPolicy: "none" },
    );
    let bytes: number;
    try {
      await fs.mkdir(dirname(options.output), { recursive: true });
      bytes = await writeArchive(options.output, stream, signal);
    } finally {
      await stream.cancel().catch(() => {});
    }
    if (options.json) {
      await outputJson(createSuccessEnvelope("knowledge export", { bytes }));
    } else if (!options.quiet) {
      cliLogger.info(`Downloaded the OKF archive (${bytes} bytes).`);
    }
  } catch (error) {
    if (signal.aborted) throw EXPORT_INTERRUPTED.create();
    if (error instanceof Error && "status" in error && error.status === 413) {
      throw new Error(
        "Knowledge export exceeds the size limit. Use at most 10,000 files, 8 MiB per file and 1 GiB of source text.",
      );
    }
    throw error;
  } finally {
    dispose();
  }
}
