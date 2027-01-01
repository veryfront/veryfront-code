/** Keep bundle-relative paths intact. The browser would resolve / against the preview host. */
export function knowledgeReference(href: string): string | null {
  if (href.trim() !== href || href.includes("\\") || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) {
    return null;
  }
  return /\.mdx?$/i.test(href.split(/[?#]/, 1)[0] ?? "") ? href : null;
}

let channel: MessagePort | undefined;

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
  const reference = knowledgeReference(link.getAttribute("href") ?? "");
  if (!reference) return;
  event.preventDefault();
  channel.postMessage(reference);
}

/** Only installed after the trusted Studio parent transfers a dedicated port. */
export function connectKnowledgeLinks(port: MessagePort): void {
  channel?.close();
  channel = port;
  document.addEventListener("click", followReference);
}
