import type { ClientComponentMeta, RSCNode } from "../types.ts";
import { escapeHtml } from "#veryfront/html/html-escape.ts";
import { encodeClientBoundaryChildren } from "../client-boundary-payload.ts";
import { isSafeSerializedPropName, stringifyProps } from "./prop-serializer.ts";

export { escapeHtml };

const SKIP_PROPS = new Set(["children", "key", "ref"]);

// Mirrors React's custom-element detection. These SVG/MathML names contain a
// hyphen but remain standard elements, so React still applies normal attribute
// aliases (for example `htmlFor` -> `for`). The `is` prop does not change the
// serialization path for customized built-ins either.
const RESERVED_HYPHENATED_ELEMENTS = new Set([
  "annotation-xml",
  "color-profile",
  "font-face",
  "font-face-format",
  "font-face-name",
  "font-face-src",
  "font-face-uri",
  "missing-glyph",
]);

function isCustomElement(tagName: string | undefined): boolean {
  return tagName?.includes("-") === true && !RESERVED_HYPHENATED_ELEMENTS.has(tagName);
}

function renderAttributeName(key: string, customElement: boolean): string {
  if (key === "className") return "class";
  if (key === "htmlFor" && !customElement) return "for";
  return key;
}

export function renderAttributes(props: Record<string, unknown>, tagName?: string): string {
  const attrs: string[] = [];
  const customElement = isCustomElement(tagName);

  for (const [key, value] of Object.entries(props)) {
    if (value == null || SKIP_PROPS.has(key)) continue;
    if (!isSafeSerializedPropName(key)) continue;

    const attrName = renderAttributeName(key, customElement);

    if (typeof value === "boolean") {
      if (value) attrs.push(attrName);
      continue;
    }

    attrs.push(`${attrName}="${escapeHtml(String(value))}"`);
  }

  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

export async function treeToHTML(
  node: RSCNode,
  clientRefs?: ReadonlyMap<string, string>,
  clientManifest?: ReadonlyMap<string, ClientComponentMeta>,
): Promise<string> {
  switch (node.type) {
    case "html":
      return node.text === undefined ? node.html ?? "" : escapeHtml(node.text);

    case "client": {
      const instanceId = `rsc-${crypto.randomUUID()}`;
      const propsJson = escapeHtml(stringifyProps(node.props ?? {}));
      const componentId = node.component ?? "";
      const moduleRef = clientRefs?.get(componentId) ?? componentId;
      const meta = clientManifest?.get(componentId);
      const exports = meta?.exports ?? [];
      let exportName = meta?.exportName ?? componentId;
      if (!exports.includes(exportName)) {
        exportName = exports.includes("default") ? "default" : exports[0] ?? "default";
      }
      const clientRef = moduleRef.includes("#") ? moduleRef : `${moduleRef}#${exportName}`;
      const children = node.children ?? [];
      const childrenHtml = await Promise.all(
        children.map((child) => treeToHTML(child, clientRefs, clientManifest)),
      );
      const childrenPayload = children.length > 0
        ? ` data-rsc-children='${escapeHtml(encodeClientBoundaryChildren(children))}'`
        : "";
      return `<div data-client-ref="${escapeHtml(clientRef)}" data-rsc-component="${
        escapeHtml(componentId)
      }" data-rsc-props='${propsJson}'${childrenPayload} data-rsc-id="${instanceId}">${
        childrenHtml.join("")
      }</div>`;
    }

    case "server": {
      if (!node.component) {
        const childrenHtml = await Promise.all(
          (node.children ?? []).map((child) => treeToHTML(child, clientRefs, clientManifest)),
        );
        return childrenHtml.join("");
      }

      const tag = node.component;
      if (!/^[A-Za-z][A-Za-z0-9:_-]*$/.test(tag)) return "";
      const attrs = renderAttributes(node.props ?? {}, tag);
      const childrenHtml = await Promise.all(
        (node.children ?? []).map((child) => treeToHTML(child, clientRefs, clientManifest)),
      );
      return `<${tag}${attrs}>${childrenHtml.join("")}</${tag}>`;
    }

    case "fragment": {
      const children = node.children ?? [];
      const childrenHtml = await Promise.all(
        children.map((child) => treeToHTML(child, clientRefs, clientManifest)),
      );
      return childrenHtml.join("");
    }

    default:
      return "";
  }
}
