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

  const compile = async (layout: LayoutItem) => {
    const path = layout.path!;
    const content = await adapter.fs.readFile(path);
    throwIfAborted(signal);
    const bundle = await compileMDX(content, { isLayout: true }, path);
    return { layout, bundle };
  };
  const bundles: Awaited<ReturnType<typeof compile>>[] = [];
  if (isInBackground()) {
    // Takes none of the turns that visitors need, and can wait for them without a limit.
    for (const layout of mdxLayouts) bundles.push(await compile(layout));
  } else {
    bundles.push(...await parallelMap(mdxLayouts, compile));
  }

  // Nothing may change the layouts of a render that was already rejected.
  throwIfAborted(signal);
  for (const { layout, bundle } of bundles) {
    layout.bundle = bundle;
  }
}
