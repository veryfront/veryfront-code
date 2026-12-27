import type { IsolatedRenderSupportInput } from "./types.ts";

export async function clientIslandBlocker(
  input: IsolatedRenderSupportInput,
): Promise<string | undefined> {
  return await input.hasClientPageIsland() ? "client page islands" : undefined;
}
