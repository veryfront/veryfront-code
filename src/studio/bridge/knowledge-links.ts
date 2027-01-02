/** Keep bundle-relative paths intact. The browser would resolve / against the preview host. */
export function knowledgeReference(href: string, companionLinks = false): string | null {
  if (href.trim() !== href || href.includes("\\") || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) {
    return null;
  }
  if (
    companionLinks &&
    /^\/references\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:xml|sh|csv|json|yaml|yml|txt|sql|toml)$/u
      .test(href)
  ) return href;
  return /\.mdx?$/i.test(href.split(/[?#]/, 1)[0] ?? "") ? href : null;
}

let channel: MessagePort | undefined;
let allowCompanions = false;

function followReference(event: MouseEvent): void {
  if (
    !channel || event.defaultPrevented || event.button !== 0 || event.metaKey ||
    event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)
  ) return;
  const link = event.target.closest("#markdown-body a[href]");
  if (
    !(link instanceof HTMLAnchorElement) || link.hasAttribute("download") ||
    (link.target && link.target !== "_self")
  ) return;
  const reference = knowledgeReference(link.getAttribute("href") ?? "", allowCompanions);
  if (!reference) return;
  event.preventDefault();
  channel.postMessage(reference);
}

/** Only installed after the trusted Studio parent transfers a dedicated port. */
export function connectKnowledgeLinks(port: MessagePort, companionLinks = false): void {
  channel?.close();
  channel = port;
  allowCompanions = companionLinks;
  document.addEventListener("click", followReference);
}
