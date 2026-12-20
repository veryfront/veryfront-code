import type { Nodes } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

type Link = Extract<
  Nodes,
  { type: "definition" | "link" | "image" | "linkReference" | "imageReference" }
>;

function collectLinks(tree: Nodes) {
  const definitions = new Map<string, string>();
  const links: Link[] = [];
  const pending: Nodes[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    // Reference resolution uses the first definition. Each declaration still
    // needs its own visibility check, including duplicates and unused ones.
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if (
      node.type === "definition" || node.type === "link" || node.type === "image" ||
      node.type === "linkReference" || node.type === "imageReference"
    ) links.push(node);
    if ("children" in node) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
    }
  }
  return { links, definitions };
}

/** Mask entire Markdown links, including labels, without moving UTF-16 offsets. */
export function maskMarkdownLinks(body: string, allows: (href: string) => boolean): string {
  const tree = parser.parse(body);
  const { links, definitions } = collectLinks(tree);
  let mask: Uint8Array | undefined;
  for (const link of links) {
    const url = "url" in link ? link.url : definitions.get(link.identifier);
    if (url !== undefined && allows(url)) continue;
    const start = link.position?.start.offset;
    const end = link.position?.end.offset;
    if (start === undefined || end === undefined) return "";
    mask ??= new Uint8Array(body.length);
    mask.fill(1, start, end);
  }
  return mask ? body.replace(/[\s\S]/g, (c, i) => mask![i] ? "\n" : c) : body;
}
