import { analyzeProjectChunks, generateChunkManifest } from "veryfront/rendering";
import { cliLogger, exitProcessAfterOutput } from "#cli/utils";
import { createFileSystem } from "veryfront/internal/platform";

export interface AnalyzeChunksOptions {
  projectDir: string;
  output?: string;
}

export async function analyzeChunksCommand(
  options: AnalyzeChunksOptions,
): Promise<void> {
  const { projectDir, output } = options;

  try {
    const fs = createFileSystem();
    const analysis = await analyzeProjectChunks(projectDir, fs);

    if (analysis.sharedDeps.size > 0) {
      cliLogger.info("Top shared dependencies:");

      const sorted = Array.from(analysis.sharedDeps.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10);

      for (const [dep, count] of sorted) {
        cliLogger.info(`  ${dep} (${count} pages)`);
      }

      cliLogger.info("");
    }

    if (analysis.suggestedChunks.length > 0) {
      cliLogger.info("Suggested chunks:");

      for (const chunk of analysis.suggestedChunks) {
        if (chunk.deps.length <= 5) continue;

        const pageCount = chunk.pages.length > 0 ? `${chunk.pages.length} pages` : "unknown pages";

        cliLogger.info(
          `  ${chunk.name} (${chunk.deps.length} deps, ${pageCount}, ~${chunk.benefit} bytes saved)`,
        );
      }

      cliLogger.info("");
    }

    if (output) {
      const manifest = generateChunkManifest(analysis);
      await fs.writeTextFile(output, JSON.stringify(manifest, null, 2));
      cliLogger.info(`Saved chunk manifest to ${output}`);
    }

    const totalSharedUsage = Array.from(analysis.sharedDeps.values()).reduce(
      (sum, count) => sum + count,
      0,
    );

    const avgUsage = analysis.sharedDeps.size > 0 ? totalSharedUsage / analysis.sharedDeps.size : 0;

    if (avgUsage > 3) {
      cliLogger.info(
        `Average shared dependency usage (${
          avgUsage.toFixed(
            2,
          )
        }) suggests splitting common UI modules.`,
      );
    }

    const hasHeavyDeps = Array.from(analysis.sharedDeps.keys()).some((dep) => {
      return (
        dep.includes("@mui/") ||
        dep.includes("framer-motion") ||
        dep.includes("three")
      );
    });

    if (hasHeavyDeps) {
      cliLogger.info(
        "Detected heavy UI libraries shared across pages. Break them into dedicated chunks.",
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    cliLogger.error(`Failed to analyze chunks: ${message}`);
    return exitProcessAfterOutput(1);
  }
}
