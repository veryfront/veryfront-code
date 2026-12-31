import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isInBackground } from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import type { LayoutItem, MdxBundle } from "#veryfront/types";
import { parallelMap, throwIfAborted } from "#veryfront/utils";

export async function compileMDXLayouts(
  layouts: LayoutItem[],
  compileMDX: (
    content: string,
    frontmatter?: Record<string, unknown>,
    filePath?: string,
  ) => Promise<MdxBundle>,
  adapter: RuntimeAdapter,
  signal?: AbortSignal,
): Promise<void> {
  const mdxLayouts = layouts.filter(
    (layout) => layout.kind === "mdx" && layout.path && !layout.bundle,
  );

  if (!mdxLayouts.length) return;

  // Background work has turns of its own, so it takes none from the visitors.
  const bundles = await parallelMap(mdxLayouts, async (layout) => {
    const path = layout.path!;
    const content = await adapter.fs.readFile(path);
    throwIfAborted(signal);
    const bundle = await compileMDX(content, { isLayout: true }, path);
    return { layout, bundle };
  }, isInBackground() ? { concurrency: 1 } : undefined);

  // Nothing may change the layouts of a render that was already rejected.
  throwIfAborted(signal);
  for (const { layout, bundle } of bundles) {
    layout.bundle = bundle;
  }
}
