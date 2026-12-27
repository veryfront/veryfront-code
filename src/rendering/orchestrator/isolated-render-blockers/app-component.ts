import { resolveAppComponentPath } from "../../layouts/utils/app-resolver.ts";
import type { IsolatedRenderSupportInput } from "./types.ts";

export async function appComponentBlocker(
  input: IsolatedRenderSupportInput,
): Promise<string | undefined> {
  const appPath = await resolveAppComponentPath(
    input.projectDir,
    input.adapter,
    input.config ?? {},
  );
  return appPath ? "a custom App component" : undefined;
}
