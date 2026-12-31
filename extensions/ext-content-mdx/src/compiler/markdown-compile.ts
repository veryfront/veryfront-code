import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
import remarkRehype from "remark-rehype";
import rehypeStarryNight from "rehype-starry-night";
import rehypeSlug from "rehype-slug";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import { visit } from "unist-util-visit";
import { toString } from "mdast-util-to-string";
import Slugger from "github-slugger";
import type { Heading, Root as MdastRoot } from "mdast";
import type { ContentCompileOptions, ContentProcessingResult } from "veryfront/extensions/content";
import { extractFrontmatter } from "veryfront/transforms/frontmatter";
import { isMarkdownPreview } from "veryfront/transforms/md-utils";
import { rehypeNodePositions } from "../plugins/rehype-node-positions.ts";

interface ExtractedHeading {
  id: string;
  text: string;
  level: number;
}

function remarkExtractHeadings(headings: ExtractedHeading[]) {
  const slugger = new Slugger();

  return (tree: MdastRoot): void => {
    visit(tree, "heading", (node: Heading) => {
      const text = toString(node);
      const id = slugger.slug(text);
      headings.push({ id, text, level: node.depth });
    });
  };
}

function escapeForJsString(str: string): string {
  return str.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$/g, "\\$");
}

function createCompiledCode(escapedHtml: string, isPreview: boolean): string {
  const injector = `dangerouslySetInnerHTML: { __html: \`${escapedHtml}\` }`;
  if (isPreview) {
    return `import { jsx as _jsx } from "react/jsx-runtime";
export default function MDContent({ components, params, ...props }) {
  return _jsx("div", {
    className: "markdown-body",
    ${injector}
  });
}
`;
  }

  return `import { jsx as _jsx } from "react/jsx-runtime";
export default function MDContent({ components, params, className, ...props }) {
  return _jsx("div", {
    className,
    ${injector}
  });
}
`;
}

export async function compileMarkdown(
  options: ContentCompileOptions,
): Promise<ContentProcessingResult> {
  const { content, frontmatter: providedFrontmatter, filePath, studioEmbed } = options;

  const { body, frontmatter: extractedFrontmatter } = extractFrontmatter(
    content,
    providedFrontmatter,
    "markdown",
  );

  const headings: ExtractedHeading[] = [];

  const pipeline = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkFrontmatter)
    .use(remarkExtractHeadings, headings)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeStarryNight)
    .use(rehypeSlug);

  pipeline.use(rehypeRaw);

  if (studioEmbed && filePath) {
    pipeline.use(rehypeNodePositions, { filePath });
  }

  // Starry Night marks every token with a `pl-*` class on a <span>. The default
  // schema permits a class only on `code[class^="language-"]`, so without this
  // entry the sanitizer strips the highlighter's entire output back to bare
  // `<span>const</span>` markup that no theme CSS can target. The allowance is
  // prefix-scoped to the class names Starry Night emits.
  const starryNightTokenClass: [string, RegExp] = ["className", /^pl-[\w-]+$/];
  const highlightSchema = {
    ...defaultSchema,
    attributes: {
      ...defaultSchema.attributes,
      span: [...(defaultSchema.attributes?.span ?? []), starryNightTokenClass],
    },
  };

  const sanitizeSchema = studioEmbed
    ? {
      ...highlightSchema,
      attributes: {
        ...highlightSchema.attributes,
        "*": [
          ...(defaultSchema.attributes?.["*"] ?? []),
          "data-node-file",
          "data-node-name",
          "data-node-line",
          "data-node-column",
          "data-node-source",
        ],
      },
    }
    : highlightSchema;

  const result = await pipeline
    .use(rehypeSanitize, sanitizeSchema)
    .use(rehypeStringify)
    .process(body);
  const html = String(result);

  const escapedHtml = escapeForJsString(html);
  const isPreview = isMarkdownPreview(filePath, extractedFrontmatter);
  const compiledCode = createCompiledCode(escapedHtml, isPreview);

  return {
    compiledCode,
    frontmatter: extractedFrontmatter,
    globals: {},
    headings,
    nodeMap: new Map(),
    rawHtml: html,
  };
}
