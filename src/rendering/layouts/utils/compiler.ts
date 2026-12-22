import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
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

  const bundles = await parallelMap(mdxLayouts, async (layout) => {
    const path = layout.path!;
    const content = await adapter.fs.readFile(path);
    throwIfAborted(signal);
    const bundle = await compileMDX(content, { isLayout: true }, path);
    return { layout, bundle };
  });

  // Nothing may change the layouts of a render that was already rejected.
  throwIfAborted(signal);
  for (const { layout, bundle } of bundles) {
    layout.bundle = bundle;
  }
}
