import { walk, walkSync } from "#std/fs/walk";
import {
  dirname,
  fromFileUrl,
  join,
  relative,
  resolve,
  toFileUrl,
} from "#std/path";
import {
  buildTestProcessEnv,
  LOOPBACK_TEST_PERMISSIONS,
  partitionDenoSuiteFiles,
  shouldRunDenoBatchInParallel,
  UNIT_DENO_TEST_ENV,
} from "./suites.ts";

export { LOOPBACK_ALLOW_NET } from "./suites.ts";

export interface ShardSpec {
  index: number;
  total: number;
}

export interface DenoTestCommandOptions {
  coverageDir: string;
  files: readonly string[];
  parallel?: boolean;
}

interface LcovLineRecord {
  covered: number;
  line: number;
}

const UNIT_COVERAGE_ENV = UNIT_DENO_TEST_ENV;
const GENERATED_VERYFRONT_CACHE_SOURCE =
  /^(?:\/|[A-Za-z]:\/)(?:[^/]+\/)*\.cache\/veryfront\/(.+)$/;

export function parseShardSpec(value: string): ShardSpec {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);

  if (
    !match || !Number.isInteger(index) || !Number.isInteger(total) ||
    total < 1 || index < 1 || index > total
  ) {
    throw new Error(
      `Invalid shard spec "${value}". Expected N/T with 1 <= N <= T.`,
    );
  }

  return { index, total };
}

export function buildDenoTestCommandArgs(
  options: DenoTestCommandOptions,
): string[] {
  return [
    "test",
    "--preload=scripts/test/coverage-progress-preload.ts",
    "--preload=src/testing/preload.ts",
    "--no-check",
    ...((options.parallel ?? true) ? ["--parallel"] : []),
    // Leaks here are load-dependent and do not reproduce on demand, so the
    // first failure has to carry the stack rather than advise a rerun.
    "--trace-leaks",
    ...LOOPBACK_TEST_PERMISSIONS,
    "--v8-flags=--max-old-space-size=8192",
    `--coverage=${options.coverageDir}`,
    "--coverage-raw-data-only",
    "--ignore=tests",
    "--ignore=src/workflow/__tests__",
    "--unstable-worker-options",
    "--unstable-net",
    ...options.files,
  ];
}

export function buildCoverageCommandArgs(
  profileDirs: string[],
  repositoryRoot = fromFileUrl(new URL("../../", import.meta.url)),
): string[] {
  const sourceRoot = toFileUrl(
    repositoryRoot.replace(/(?<![\\/])[\\/]+$/, "") + "/",
  ).href
    .replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  return [
    "coverage",
    ...profileDirs,
    `--include=^${sourceRoot}src/`,
    // cli/ ships as a published export and the unit suite already runs its 184
    // test files on every shard; without this their coverage was collected and
    // then discarded at report time. Adding it puts 267 cli/ source files and
    // 29,263 lines into the report and into the 80% gate.
    `--include=^${sourceRoot}cli/`,
    // `--exclude` takes a regex matched against the file URL, not a glob. Two
    // consequences, both verified against deno 2.7.7:
    //
    // 1. Bare `tests` also matched `cli/mcp/tools/run-tests-tool.ts`, the
    //    published module behind the `vf_run_tests` MCP tool. It would have
    //    dropped out of the report the moment cli/ entered it. Anchoring on
    //    slashes keeps the two test directories out and leaves production
    //    filenames alone.
    // 2. Glob-shaped patterns such as `src/**/*.test.ts` never compile to
    //    anything that matches, so they were doing nothing. Test files stay out
    //    because deno always applies its own `test\.(js|mjs|ts|jsx|tsx)$`
    //    exclusion on top of these, which covers both `x.test.ts` and
    //    `x_test.ts`. Do not add glob patterns back here.
    "--exclude=/tests/",
    "--exclude=/__tests__/",
    "--lcov",
  ];
}

const WORKSPACE_RECORD_PREFIX = "# veryfront-coverage-workspace: ";

export interface LcovArtifactReport {
  path: string;
  content: string;
}

type NormalizedLcovSource =
  | { kind: "source"; path: string }
  | { kind: "drop-generated-cache" };

function validateProducerWorkspace(value: unknown): string {
  if (
    typeof value !== "string" || !/^(?:\/|[A-Za-z]:[\\/])/.test(value) ||
    /[\r\n\0]/.test(value) ||
    value.replaceAll("\\", "/").split("/").some((part) =>
      part === "." || part === ".."
    )
  ) {
    throw new Error("Invalid LCOV producer workspace provenance.");
  }
  const root = value.replaceAll("\\", "/").replace(/(?<!\/)\/+$/, "");
  if (!root || /^[A-Za-z]:$/.test(root)) {
    throw new Error("Invalid LCOV producer workspace provenance.");
  }
  return root;
}

export function annotateLcovWorkspace(
  report: string,
  workspace: string,
): string {
  const root = validateProducerWorkspace(workspace);
  return `${WORKSPACE_RECORD_PREFIX}${JSON.stringify(root)}\n${report}`;
}

/** Producer provenance applies only within its uploaded artifact directory. */
export function normalizeLcovArtifacts(
  reports: readonly LcovArtifactReport[],
  workspace: string,
  sourceExists: (relativePath: string) => boolean,
): string[] {
  const roots = new Map<string, string>();
  function recordProducerRoot(directory: string, root: string): void {
    for (const [scope, existing] of roots) {
      const related = directory === scope ||
        directory.startsWith(`${scope}/`) ||
        scope.startsWith(`${directory}/`);
      if (related && existing !== root) {
        throw new Error("Conflicting LCOV producer workspace provenance.");
      }
    }
    roots.set(directory, root);
  }
  for (const report of reports) {
    const directory = dirname(resolve(report.path)).replaceAll("\\", "/");
    for (const line of report.content.split(/\r?\n/)) {
      if (!line.startsWith(WORKSPACE_RECORD_PREFIX)) continue;
      let value: unknown;
      try {
        value = JSON.parse(line.slice(WORKSPACE_RECORD_PREFIX.length));
      } catch {
        throw new Error("Invalid LCOV producer workspace provenance.");
      }
      const root = validateProducerWorkspace(value);
      recordProducerRoot(directory, root);
    }
  }
  return reports.map((report) => {
    const directory = dirname(resolve(report.path)).replaceAll("\\", "/");
    const producer = [...roots].find(([scope]) =>
      directory === scope || directory.startsWith(`${scope}/`)
    )?.[1];
    return normalizeLcovSourcePaths(report.content, [
      workspace,
      ...githubWorkspaceRoots(workspace),
      ...(producer ? [producer] : []),
      ...(producer ? githubWorkspaceRoots(producer) : []),
    ], sourceExists);
  });
}

/**
 * Rewrite verified checkout prefixes, drop generated MDX cache records, and
 * fail closed when a path that should be a checkout source is missing.
 */
export function normalizeLcovSourcePaths(
  report: string,
  producerRoots: readonly string[],
  sourceExists: (relativePath: string) => boolean,
): string {
  const prefixes = producerRoots.map((root) =>
    validateProducerWorkspace(root) + "/"
  );
  const newline = report.includes("\r\n") ? "\r\n" : "\n";
  const output: string[] = [];
  let keepRecord = true;

  for (const line of report.split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      const source = normalizeLcovSource(line.slice(3), prefixes, sourceExists);
      if (source.kind === "drop-generated-cache") {
        keepRecord = false;
        continue;
      }
      keepRecord = true;
      output.push(`SF:${source.path}`);
      continue;
    }
    if (!keepRecord) {
      if (line === "end_of_record") keepRecord = true;
      continue;
    }
    output.push(line);
  }

  return output.join(newline);
}

function findMostSpecificCheckoutPrefix(
  source: string,
  prefixes: readonly string[],
): string | undefined {
  let prefix: string | undefined;
  for (const candidate of prefixes) {
    if (
      source.startsWith(candidate) &&
      (!prefix || candidate.length > prefix.length)
    ) prefix = candidate;
  }
  return prefix;
}

function verifyCheckoutSource(
  relativePath: string,
  sourceExists: (relativePath: string) => boolean,
): NormalizedLcovSource {
  if (!sourceExists(relativePath)) {
    throw new Error(
      `LCOV source path does not exist in the project: ${relativePath}`,
    );
  }
  return { kind: "source", path: relativePath };
}

function normalizeLcovSource(
  source: string,
  prefixes: readonly string[],
  sourceExists: (relativePath: string) => boolean,
): NormalizedLcovSource {
  const portable = source.replaceAll("\\", "/");
  // Match the cache shape only below a verified checkout root, so a checkout
  // that itself lives under a `.cache/veryfront/` directory keeps its sources.
  const producerPrefix = findMostSpecificCheckoutPrefix(portable, prefixes);
  const producerRelative = producerPrefix
    ? normalizeRelativeLcovPath(portable.slice(producerPrefix.length))
    : undefined;
  const cacheCandidate = producerRelative !== undefined
    ? `/${producerRelative}`
    : portable;
  if (isGeneratedVeryfrontCacheSource(cacheCandidate)) {
    return { kind: "drop-generated-cache" };
  }

  if (!portable.startsWith("/") && !/^[A-Za-z]:\//.test(portable)) {
    const relative = normalizeRelativeLcovPath(portable);
    return verifyCheckoutSource(relative, sourceExists);
  }

  if (producerRelative !== undefined) {
    const relative = producerRelative;
    return verifyCheckoutSource(relative, sourceExists);
  }

  const githubCheckout = /^\/home\/runner\/_?work\/([^/]+)\/\1\/(.+)$/.exec(
    portable,
  );
  if (githubCheckout?.[2]) {
    const relative = normalizeRelativeLcovPath(githubCheckout[2]);
    return verifyCheckoutSource(relative, sourceExists);
  }

  const windowsGithubCheckout = /^[A-Za-z]:\/a\/([^/]+)\/\1\/(.+)$/.exec(
    portable,
  );
  if (windowsGithubCheckout?.[2]) {
    const relative = normalizeRelativeLcovPath(windowsGithubCheckout[2]);
    return verifyCheckoutSource(relative, sourceExists);
  }

  throw new Error(
    `LCOV source is outside a recognized repository checkout: ${source}`,
  );
}

function isGeneratedVeryfrontCacheSource(source: string): boolean {
  // Dot segments must reach checkout validation rather than hide a record.
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(source)) return false;
  const cachePath = GENERATED_VERYFRONT_CACHE_SOURCE.exec(source)?.[1];
  return cachePath !== undefined &&
    (cachePath.startsWith("veryfront-mdx-esm/") || cachePath.endsWith(".mjs"));
}

function normalizeRelativeLcovPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) {
        throw new Error(`LCOV source path escapes the project: ${path}`);
      }
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (parts.length === 0) {
    throw new Error(`LCOV source path is empty after normalization: ${path}`);
  }
  return parts.join("/");
}

function githubWorkspaceRoots(root: string): string[] {
  const portable = root.replaceAll("\\", "/").replace(/(?<!\/)\/+$/, "");
  const match = /^\/home\/runner\/(_?work)\/([^/]+)\/\2$/.exec(portable);
  if (!match?.[1] || !match[2]) return [];
  const alternate = match[1] === "_work" ? "work" : "_work";
  return [`/home/runner/${alternate}/${match[2]}/${match[2]}`];
}

export function mergeLcovReports(reports: string[]): string {
  const blockLayouts = reports.map(collectBranchBlockLayouts);
  const shiftedBlockLines = findShiftedBranchBlockLines(blockLayouts);
  const files = new Map<string, {
    lines: Map<number, number>;
    branches: Map<string, { key: [number, number, number]; hits: number }>;
  }>();

  function collectReport(report: string, reportIndex: number): void {
    let currentFile: string | undefined;

    function mergeBranchRecord(
      file: NonNullable<ReturnType<typeof files.get>>,
      line: string,
      sourceFile: string,
    ): void {
      // Deno emits numeric BRDA:<line>,<block>,<branch>,<hits|-> only. Other
      // forms (for example lcov 2.x `e`-prefixed exception blocks) are
      // intentionally dropped. Deno derives block ids from V8 function
      // indexes, which can differ between otherwise equivalent reports. If
      // every report has the same block shape on a line but the ids differ,
      // use each block's source-order ordinal so coverage tools see one stable
      // condition set. If a report omits a block or the branch shapes
      // differ, ordinals would not line up, so the emitted ids are kept.
      const match = /^BRDA:(\d+),(\d+),(\d+),(\d+|-)\s*$/.exec(line);
      if (!match) return;
      const lineNumber = Number(match[1]);
      const emittedBlock = Number(match[2]);
      const layout = blockLayouts[reportIndex]?.get(sourceFile)?.get(
        lineNumber,
      );
      const blockOrdinal = layout?.ids.indexOf(emittedBlock) ?? -1;
      const block = shiftedBlockLines.get(sourceFile)?.has(lineNumber) &&
          blockOrdinal >= 0
        ? blockOrdinal
        : emittedBlock;
      const key: [number, number, number] = [
        lineNumber,
        block,
        Number(match[3]),
      ];
      const hits = match[4] === "-" ? 0 : Number(match[4]);
      const id = key.join(",");
      const existing = file.branches.get(id);
      file.branches.set(id, { key, hits: (existing?.hits ?? 0) + hits });
    }
    function mergeRecord(line: string): void {
      if (line.startsWith("SF:")) {
        currentFile = line.slice(3).trim();
        if (!files.has(currentFile)) {
          files.set(currentFile, { lines: new Map(), branches: new Map() });
        }
        return;
      }

      if (line === "end_of_record") {
        currentFile = undefined;
        return;
      }
      if (!currentFile) return;
      const file = files.get(currentFile);
      if (!file) return;

      if (line.startsWith("DA:")) {
        const record = parseLcovLine(line);
        if (record) {
          file.lines.set(
            record.line,
            (file.lines.get(record.line) ?? 0) + record.covered,
          );
        }
      } else if (line.startsWith("BRDA:")) {
        mergeBranchRecord(file, line, currentFile);
      }
    }
    for (const line of report.split(/\r?\n/)) mergeRecord(line);
  }
  for (let reportIndex = 0; reportIndex < reports.length; reportIndex++) {
    const report = reports[reportIndex];
    if (report !== undefined) collectReport(report, reportIndex);
  }

  return [...files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, { lines, branches }]) => {
      const sortedLines = [...lines.entries()].sort(([a], [b]) => a - b);
      const coveredLines = sortedLines.filter(([, hits]) => hits > 0).length;

      const sortedBranches = [...branches.values()].sort((
        { key: a },
        { key: b },
      ) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      const branchRecords = sortedBranches.length === 0 ? [] : [
        ...sortedBranches.map(({ key, hits }) =>
          `BRDA:${key.join(",")},${hits}`
        ),
        `BRF:${sortedBranches.length}`,
        `BRH:${sortedBranches.filter(({ hits }) => hits > 0).length}`,
      ];

      return [
        `SF:${file}`,
        ...sortedLines.map(([line, hits]) => `DA:${line},${hits}`),
        `LH:${coveredLines}`,
        `LF:${sortedLines.length}`,
        ...branchRecords,
        "end_of_record",
      ].join("\n");
    })
    .join("\n");
}

interface BranchBlockLayout {
  /** Emitted block ids on the line, in source order. */
  ids: number[];
  /** Branch count of each block, in the same order. */
  branchCounts: number[];
}

function collectBranchBlockLayouts(
  report: string,
): Map<string, Map<number, BranchBlockLayout>> {
  const blocks = new Map<string, Map<number, Map<number, Set<number>>>>();
  let currentFile: string | undefined;

  for (const line of report.split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      currentFile = line.slice(3).trim();
      continue;
    }
    if (line === "end_of_record") {
      currentFile = undefined;
      continue;
    }
    if (!currentFile) continue;

    const match = /^BRDA:(\d+),(\d+),(\d+),(?:\d+|-)\s*$/.exec(line);
    if (!match) continue;
    const lineNumber = Number(match[1]);
    const block = Number(match[2]);
    const fileBlocks = blocks.get(currentFile) ??
      new Map<number, Map<number, Set<number>>>();
    const lineBlocks = fileBlocks.get(lineNumber) ??
      new Map<number, Set<number>>();
    const branches = lineBlocks.get(block) ?? new Set<number>();
    branches.add(Number(match[3]));
    lineBlocks.set(block, branches);
    fileBlocks.set(lineNumber, lineBlocks);
    blocks.set(currentFile, fileBlocks);
  }

  return new Map(
    [...blocks].map(([file, lines]) => [
      file,
      new Map(
        [...lines].map(([line, lineBlocks]) => {
          const ids = [...lineBlocks.keys()].sort((a, b) => a - b);
          return [line, {
            ids,
            branchCounts: ids.map((id) => lineBlocks.get(id)?.size ?? 0),
          }];
        }),
      ),
    ]),
  );
}

/**
 * Lines whose block ids differ between reports while every report carries the
 * same blocks in shape: the same number of blocks, each with the same number
 * of branches in source order. Only those can be aligned by source-order
 * ordinal. A line where some report omits a block, or where the branch shapes
 * differ, keeps its emitted ids, because an ordinal there could attribute one
 * condition's hits to another. LCOV carries no column data, so a line with one
 * shifted block and a line whose shards each saw a different same-shaped
 * condition look identical; the shifted-id case is the one Deno produces.
 */
function findShiftedBranchBlockLines(
  layouts: Map<string, Map<number, BranchBlockLayout>>[],
): Map<string, Set<number>> {
  const seen = new Map<string, { ids: string; shape: string }>();
  const differing = new Map<string, { file: string; line: number }>();
  const mismatched = new Set<string>();

  function observeLine(
    file: string,
    line: number,
    blocks: BranchBlockLayout,
  ): void {
    const id = `${file}\0${line}`;
    const ids = blocks.ids.join(",");
    const shape = blocks.branchCounts.join(",");
    const first = seen.get(id);
    if (first === undefined) {
      seen.set(id, { ids, shape });
      return;
    }
    if (first.shape !== shape) mismatched.add(id);
    if (first.ids !== ids) differing.set(id, { file, line });
  }
  for (const layout of layouts) {
    for (const [file, lines] of layout) {
      for (const [line, blocks] of lines) {
        observeLine(file, line, blocks);
      }
    }
  }

  const shifted = new Map<string, Set<number>>();
  for (const [id, { file, line }] of differing) {
    if (mismatched.has(id)) continue;
    const fileLines = shifted.get(file) ?? new Set<number>();
    fileLines.add(line);
    shifted.set(file, fileLines);
  }
  return shifted;
}

async function runShard(args: string[]): Promise<void> {
  const shardValue = readOption(args, "--shard");
  const coverageDir = readOption(args, "--coverage-dir") ?? "coverage";
  const shard = parseShardSpec(shardValue ?? "");

  await removeIfExists(coverageDir);
  await runDeno(["task", "generate"]);

  // Keep merge mode usable with `--no-npm`: the planner owns shard selection,
  // but its layout validator imports the Babel parser and is only needed here.
  const { planSuiteFiles } = await import("./run-suite.ts");
  const { files } = await planSuiteFiles({ suite: "coverage:unit", shard });

  await runShardBatches(coverageDir, partitionDenoSuiteFiles(files, null));
}

export async function runShardBatches(
  coverageDir: string,
  batches: readonly string[][],
  run = runDeno,
  report = writeShardReport,
  progressOptions?: CoverageProgressOptions,
): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    for (const batch of batches) {
      await withCoverageProgress(
        batch,
        (progressDir, signal) =>
          run(
            buildDenoTestCommandArgs({
              coverageDir,
              files: batch,
              parallel: shouldRunDenoBatchInParallel(true, batch),
            }),
            {
              ...UNIT_COVERAGE_ENV,
              VERYFRONT_COVERAGE_PROGRESS_DIR: progressDir,
              VERYFRONT_COVERAGE_TIMEOUT_MS: String(
                progressOptions?.timeoutMs ?? 120_000,
              ),
            },
            signal,
          ),
        progressOptions,
      );
    }

    // A worker can leave an incomplete profile even when all tests pass.
    // Only malformed JSON warrants recollection. Test, I/O and report errors
    // propagate immediately, including Deno's profile schema checks.
    const malformed = malformedProfiles(coverageDir);
    if (!malformed.length) return await report(coverageDir);

    const message =
      `Malformed coverage profiles in ${coverageDir} (attempt ${attempt}/2): ${
        malformed.join(", ")
      }`;
    if (attempt === 2) throw new Error(message);

    // Keep the entire first collection outside the report tree. Deno creates
    // the original directory again when the next batch starts.
    const saved = join(
      dirname(coverageDir),
      `invalid-coverage-${crypto.randomUUID()}`,
    );
    await Deno.rename(coverageDir, saved);
    console.warn(
      `${message}. Saved profiles in ${saved}. Collecting the entire shard again.`,
    );
  }
}

interface CoverageProgressOptions {
  timeoutMs?: number;
  intervalMs?: number;
  warn?: (message: string) => void;
}

/** Track worker unload independently of Deno's interleaved test result output. */
async function withCoverageProgress(
  files: readonly string[],
  run: (progressDir: string, signal: AbortSignal) => Promise<void>,
  { intervalMs = 60_000, warn = console.warn }: CoverageProgressOptions = {},
): Promise<void> {
  const planned = files.map((file) => ({
    file,
    // Deno.mainModule preserves the path supplied to the CLI, including symlinks.
    url: toFileUrl(resolve(file)).href,
  }));
  const progressDir = await Deno.makeTempDir({
    prefix: "vf-coverage-progress-",
  });
  const controller = new AbortController();
  let previousPending = planned.length;
  const timer = setInterval(() => {
    const unloaded = new Set<string>();
    let checkpoint: string | undefined;
    try {
      for (const entry of Deno.readDirSync(progressDir)) {
        if (!entry.isFile) continue;
        const contents = Deno.readTextFileSync(join(progressDir, entry.name));
        if (entry.name === "composer.watch") checkpoint = contents;
        else unloaded.add(contents);
      }
    } catch (error) {
      warn(
        `Coverage shard: unable to read worker progress (${
          (error as Error).name
        }).`,
      );
      return;
    }
    const pending = planned.filter(({ url }) => !unloaded.has(url));
    // A blocked JS thread cannot fire its own timeout. Allow one progress
    // interval for the in-worker diagnostic to report pending promises.
    if (checkpoint && !controller.signal.aborted) {
      const [deadline, file, ...stack] = checkpoint.split("\n");
      if (
        file && !unloaded.has(file) &&
        Date.now() >= Number(deadline) + intervalMs
      ) {
        const message =
          `Coverage file timed out: ${file}\nLast worker checkpoint:\n${
            stack.join("\n")
          }`;
        warn(message);
        controller.abort(new Error(message));
        return;
      }
    }
    if (pending.length === previousPending) {
      warn(
        pending.length === 0
          ? "Coverage shard: all test files reached unload; waiting for Deno test to exit."
          : `Coverage shard: no additional test files reached unload in the last progress interval. ` +
            `Outstanding files (${pending.length}):\n${
              pending.map(({ file }) => `  ${file}`).join("\n")
            }`,
      );
    }
    previousPending = pending.length;
  }, intervalMs);
  try {
    await run(progressDir, controller.signal);
    controller.signal.throwIfAborted();
  } finally {
    clearInterval(timer);
    try {
      await Deno.remove(progressDir, { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        warn(
          `Coverage shard: unable to remove worker progress (${
            (error as Error).name
          }).`,
        );
      }
    }
  }
}

function malformedProfiles(coverageDir: string): string[] {
  const malformed: string[] = [];
  for (
    const entry of walkSync(coverageDir, {
      includeDirs: false,
      exts: [".json"],
    })
  ) {
    const content = Deno.readTextFileSync(entry.path);
    try {
      JSON.parse(content);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      malformed.push(relative(coverageDir, entry.path));
    }
  }
  return malformed;
}

export async function writeShardReport(coverageDir: string): Promise<void> {
  // Deno validates every profile and names the broken file on stderr. Even
  // a zero-byte profile can mean the writer lost the rest of its modules.
  const lcov = await captureDeno(buildCoverageCommandArgs([coverageDir]));
  await clearCoverageProfileJson(coverageDir);
  await Deno.writeTextFile(
    `${coverageDir}/lcov.info`,
    prepareProducedLcov(lcov),
  );
}

function checkoutSourceExists(relativePath: string): boolean {
  try {
    return Deno.statSync(relativePath).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function prepareProducedLcov(report: string): string {
  const workspace = Deno.cwd();
  return annotateLcovWorkspace(
    normalizeLcovSourcePaths(report, [workspace], checkoutSourceExists),
    workspace,
  );
}

async function runReport(args: string[]): Promise<void> {
  const coverageDir = args[0];
  if (!coverageDir) {
    throw new Error("A coverage profile directory is required.");
  }
  const lcov = await captureDeno(buildCoverageCommandArgs([coverageDir]));
  await Deno.writeTextFile(
    `${coverageDir}/lcov.info`,
    prepareProducedLcov(lcov),
  );
}

async function runMerge(args: string[]): Promise<void> {
  const threshold = Number(readOption(args, "--threshold") ?? "80");
  const coveragePaths = args.filter((arg, index) =>
    !arg.startsWith("--") && args[index - 1] !== "--threshold"
  );

  if (!Number.isFinite(threshold)) {
    throw new Error("Coverage threshold must be a number.");
  }
  if (coveragePaths.length === 0) {
    throw new Error("At least one LCOV file or directory is required.");
  }

  await removeIfExists("coverage");
  await Deno.mkdir("coverage", { recursive: true });

  const lcovFiles = await collectLcovFiles(coveragePaths);
  if (lcovFiles.length === 0) {
    throw new Error("No LCOV files found to merge.");
  }

  // Coverage producers run on both hosted and self-hosted checkouts. Normalize
  // before merging so identical source files share records across runner roots.
  const reports = await Promise.all(lcovFiles.map(async (path) => ({
    path,
    content: await Deno.readTextFile(path),
  })));
  const normalizedReports = normalizeLcovArtifacts(
    reports,
    Deno.cwd(),
    checkoutSourceExists,
  );
  const lcov = mergeLcovReports(normalizedReports);
  await Deno.writeTextFile("coverage/lcov.info", lcov);
  await runDeno([
    "run",
    "--allow-read",
    fromFileUrl(new URL("../lint/check-coverage.ts", import.meta.url)),
    String(threshold),
  ]);
}

function parseLcovLine(line: string): LcovLineRecord | undefined {
  const match = /^DA:(\d+),(\d+)/.exec(line);
  if (!match) return undefined;

  const lineNumber = Number(match[1]);
  const covered = Number(match[2]);
  if (!Number.isInteger(lineNumber) || !Number.isFinite(covered)) {
    return undefined;
  }

  return { line: lineNumber, covered };
}

function readOption(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);

  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1];
  return undefined;
}

async function collectLcovFiles(paths: string[]): Promise<string[]> {
  const files: string[] = [];

  for (const path of paths) {
    const stat = await Deno.stat(path);
    if (stat.isFile) {
      files.push(path);
      continue;
    }

    for await (
      const entry of walk(path, {
        includeDirs: false,
        exts: [".info"],
      })
    ) {
      if (entry.name === "lcov.info") {
        files.push(entry.path);
      }
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
}

async function clearCoverageProfileJson(path: string): Promise<void> {
  for await (
    const entry of walk(path, {
      includeDirs: false,
      exts: [".json"],
    })
  ) {
    await Deno.remove(entry.path);
  }
}

async function removeIfExists(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/** The last test file deno test reported, from its `./path.test.ts => ...` progress lines. */
export function lastReportedTestFile(output: string): string | undefined {
  let last: string | undefined;
  for (
    const match of output.matchAll(/(?:^|\s)(\.\/\S+\.test\.[cm]?[jt]sx?) =>/gm)
  ) last = match[1];
  return last;
}

/**
 * Why a deno child failed. A signal exit (status.signal, or a code above 128 from the shell)
 * is a runtime crash, reported apart from test failures so it is not read as missing coverage.
 */
export function describeDenoExit(
  args: string[],
  status: { code: number; signal: Deno.Signal | null },
  lastTestFile?: string,
): string {
  const command = `deno ${args.join(" ")}`;
  const signalNumber = status.code > 128 ? status.code - 128 : undefined;
  if (status.signal === null && signalNumber === undefined) {
    return `${command} exited with ${status.code}`;
  }
  const signal = status.signal ??
    (signalNumber === 11 ? "SIGSEGV" : `signal ${signalNumber}`);
  const after = lastTestFile ? ` after ${lastTestFile} passed` : "";
  return `Deno runtime crash: ${command} died with ${signal} (exit ${status.code})${after}. ` +
    "This is a runtime crash, not a test failure or a coverage shortfall; rerun the shard.";
}

async function runDeno(
  args: string[],
  env?: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  const child = new Deno.Command("deno", {
    args,
    clearEnv: true,
    env: buildTestProcessEnv(Deno.env.toObject(), env),
    stdout: "piped",
    stderr: "inherit",
    signal,
  }).spawn();
  // Stream stdout through unchanged, keeping the tail to name the last file reported before a crash.
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of child.stdout) {
    await Deno.stdout.write(chunk);
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-64 * 1024);
  }
  const status = await child.status;
  signal?.throwIfAborted();
  if (!status.success) {
    const message = describeDenoExit(args, status, lastReportedTestFile(tail));
    const summary = Deno.env.get("GITHUB_STEP_SUMMARY");
    if (summary && message.startsWith("Deno runtime crash")) {
      await Deno.writeTextFile(
        summary,
        `### Coverage shard: runtime crash\n\n${message}\n`,
        { append: true },
      );
    }
    throw new Error(message);
  }
}

async function captureDeno(args: string[]): Promise<string> {
  const output = await new Deno.Command("deno", {
    args,
    clearEnv: true,
    env: buildTestProcessEnv(Deno.env.toObject()),
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!output.success) {
    throw new Error(`deno ${args.join(" ")} exited with ${output.code}`);
  }
  return new TextDecoder().decode(output.stdout);
}

if (import.meta.main) {
  const [mode, ...rawArgs] = Deno.args.filter((arg) => arg !== "--");
  if (mode === "shard") {
    await runShard(rawArgs);
  } else if (mode === "merge") {
    await runMerge(rawArgs);
  } else if (mode === "report") {
    await runReport(rawArgs);
  } else {
    throw new Error("Usage: coverage-ci.ts <shard|merge|report> [options]");
  }
}
