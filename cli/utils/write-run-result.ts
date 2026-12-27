import { dirname } from "veryfront/internal/platform/path";
import { getEnv, mkdir, writeTextFile } from "veryfront/internal/platform";
import { sanitizeRunOutputForLogging } from "./sanitize-run-output.ts";

const RUN_RESULT_PATH_ENV = "VERYFRONT_RUN_RESULT_PATH";

function getRunResultPath(): string | null {
  const value = getEnv(RUN_RESULT_PATH_ENV)?.trim();
  return value ? value : null;
}

export async function writeRunResultIfConfigured(value: unknown): Promise<void> {
  const resultPath = getRunResultPath();
  if (!resultPath) {
    return;
  }

  await mkdir(dirname(resultPath), { recursive: true });
  await writeTextFile(
    resultPath,
    JSON.stringify(sanitizeRunOutputForLogging(value), null, 2),
  );
}
