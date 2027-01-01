import { INVALID_ARGUMENT } from "#veryfront/errors";
import { primordialArrayFilter } from "#veryfront/platform/compat/primordials/array.ts";
import type { ResolvedContentContext } from "#veryfront/platform/adapters/fs/veryfront/types.ts";
import type { StyleScopeProfile } from "#veryfront/html/styles-builder/style-scope-profile.ts";
import type { HandlerContext } from "../../types.ts";
import { getStringConfig } from "./own-config.ts";

const ReflectApply = Reflect.apply;
const ObjectValues = Object.values;
const ArraySome = Array.prototype.some;

export type StyleArtifactBuildSelector = {
  branch?: string;
  environmentName?: string;
  releaseId?: string;
};

export type StyleArtifactSourceFile = { path: string; content?: string };

type StyleArtifactSourceProvider = {
  getAllSourceFiles: () => Promise<StyleArtifactSourceFile[]> | StyleArtifactSourceFile[];
  getContentContext?: () => ResolvedContentContext | null;
};

type OptionalTextFileReader = {
  readOptionalTextFile(path: string): Promise<string>;
};

const DEFAULT_STYLESHEET_PATHS = [
  "globals.css",
  "global.css",
  "styles/globals.css",
  "app/globals.css",
  "src/globals.css",
  "src/styles/globals.css",
];

function optionalString(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function resolveStyleArtifactBuildSelector(
  config: Record<string, unknown>,
  ctx: HandlerContext,
): StyleArtifactBuildSelector {
  const explicitSelector: StyleArtifactBuildSelector = {
    branch: getStringConfig(config, ["branch"]),
    environmentName: getStringConfig(config, ["environment_name", "environmentName"]),
    releaseId: getStringConfig(config, ["release_id", "releaseId"]),
  };
  const hasExplicitSelector = ReflectApply(ArraySome, ObjectValues(explicitSelector), [
    (value: unknown) => typeof value === "string" && value.length > 0,
  ]) as boolean;
  const selector: StyleArtifactBuildSelector = hasExplicitSelector ? explicitSelector : {
    branch: optionalString(ctx.requestContext?.branch || ctx.parsedDomain?.branch),
    environmentName: optionalString(ctx.environmentName),
    releaseId: optionalString(ctx.releaseId),
  };
  let count = 0;
  if (typeof selector.branch === "string" && selector.branch.length > 0) count += 1;
  if (typeof selector.environmentName === "string" && selector.environmentName.length > 0) {
    count += 1;
  }
  if (typeof selector.releaseId === "string" && selector.releaseId.length > 0) count += 1;

  if (count !== 1) {
    throw INVALID_ARGUMENT.create({ detail: "Exactly one style artifact selector is required" });
  }

  return selector;
}

export function getStyleArtifactSourceProvider(
  ctx: HandlerContext,
): StyleArtifactSourceProvider | null {
  const wrappedFs = ctx.adapter.fs as { getUnderlyingAdapter?: () => unknown };
  if (typeof wrappedFs.getUnderlyingAdapter !== "function") return null;

  const fsAdapter = wrappedFs.getUnderlyingAdapter() as {
    getAllSourceFiles?: StyleArtifactSourceProvider["getAllSourceFiles"];
    getContentContext?: StyleArtifactSourceProvider["getContentContext"];
  };
  if (typeof fsAdapter.getAllSourceFiles !== "function") return null;

  return {
    getAllSourceFiles: fsAdapter.getAllSourceFiles.bind(fsAdapter),
    getContentContext: typeof fsAdapter.getContentContext === "function"
      ? fsAdapter.getContentContext.bind(fsAdapter)
      : undefined,
  };
}

function stylesheetCandidatePaths(stylesheetPath?: string): string[] {
  return stylesheetPath ? [stylesheetPath.replace(/^\/+/, "")] : DEFAULT_STYLESHEET_PATHS;
}

function textFromFileContent(content: Uint8Array | string): string {
  return typeof content === "string" ? content : new TextDecoder().decode(content);
}

function getOptionalTextFileReader(ctx: HandlerContext): OptionalTextFileReader | null {
  const wrappedFs = ctx.adapter.fs as {
    getUnderlyingAdapter?: () => unknown;
    readOptionalTextFile?: OptionalTextFileReader["readOptionalTextFile"];
  };

  if (typeof wrappedFs.readOptionalTextFile === "function") {
    return { readOptionalTextFile: wrappedFs.readOptionalTextFile.bind(wrappedFs) };
  }

  if (typeof wrappedFs.getUnderlyingAdapter !== "function") return null;
  const underlying = wrappedFs.getUnderlyingAdapter() as Partial<OptionalTextFileReader>;
  if (typeof underlying.readOptionalTextFile !== "function") return null;

  return { readOptionalTextFile: underlying.readOptionalTextFile.bind(underlying) };
}

export async function readStylesheetFromAdapter(
  ctx: HandlerContext,
  stylesheetPath?: string,
): Promise<string | undefined> {
  const optionalReader = getOptionalTextFileReader(ctx);

  for (const path of stylesheetCandidatePaths(stylesheetPath)) {
    try {
      const content = optionalReader
        ? await optionalReader.readOptionalTextFile(path)
        : textFromFileContent(await ctx.adapter.fs.readFile(path));
      if (content) return content;
    } catch {
      // keep searching
    }
  }

  return undefined;
}

export async function resolveStyleArtifactSourceFiles(
  ctx: HandlerContext,
  styleProfile: StyleScopeProfile,
  collectLocalProjectSourceFiles: (
    options: { projectDir: string; styleProfile: StyleScopeProfile },
  ) => Promise<StyleArtifactSourceFile[]>,
): Promise<{ files: StyleArtifactSourceFile[]; contentContext: ResolvedContentContext | null }> {
  const sourceProvider = getStyleArtifactSourceProvider(ctx);
  if (sourceProvider) {
    return {
      files: await sourceProvider.getAllSourceFiles(),
      contentContext: sourceProvider.getContentContext?.() ?? null,
    };
  }

  return {
    files: await collectLocalProjectSourceFiles({
      projectDir: ctx.projectDir,
      styleProfile,
    }),
    contentContext: null,
  };
}

export function findReleaseStyleConfigSource(
  files: StyleArtifactSourceFile[],
  fileNames: readonly import("#veryfront/config/config-files.ts").VeryfrontConfigFileName[],
) {
  let source: import("#veryfront/config/loader.ts").HostedConfigSource | null = null;
  for (let index = 0; index < fileNames.length; index++) {
    const fileName = fileNames[index]!;
    const file = primordialArrayFilter(files, (file) => file.path === fileName)[0];
    if (typeof file?.content === "string") {
      source = { fileName, source: file.content };
      break;
    }
  }
  return source;
}
