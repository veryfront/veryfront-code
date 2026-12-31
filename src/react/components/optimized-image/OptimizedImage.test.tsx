import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { JSDOM } from "npm:jsdom@28.0.0";
import { renderToString } from "react-dom/server";
import { OptimizedImage } from "./OptimizedImage.tsx";
import { SimpleOptimizedImage } from "./SimpleOptimizedImage.tsx";
import { OptimizedBackgroundImage } from "./OptimizedBackgroundImage.tsx";
import { useOptimizedImage } from "./useOptimizedImage.ts";

const photo = { src: "/photo.jpg?v=2", width: 640, targetWidths: [320, 640], alt: "Bridge" };
const webp =
  "/.veryfront/optimized-images/photo-320w.webp 320w, /.veryfront/optimized-images/photo-640w.webp 640w";

describe("optimized images", () => {
  it("preserves format order and uses the original URL if its format was excluded", () => {
    const tree: DocumentFragment = JSDOM.fragment(
      renderToString(
        <OptimizedImage
          {...photo}
          formats={["avif", "webp"]}
          sizes="50vw"
          priority
          loading="lazy"
        />,
      ),
    );
    const sources = Array.from(tree.querySelectorAll("source"));
    assertEquals(sources.map((node) => node.type), ["image/avif", "image/webp"]);
    assertEquals(sources[1]!.srcset, webp);
    assertEquals(sources[1]!.sizes, "50vw");
    const image = tree.querySelector("img")!;
    assertEquals(image.getAttribute("src"), photo.src);
    assertEquals(image.getAttribute("loading"), "eager");
    assert(!image.hasAttribute("role"));
    assert(!image.hasAttribute("tabindex"));
  });
  it("exposes the largest emitted JPEG fallback for a JPG asset", () => {
    const result = useOptimizedImage(photo.src, {
      width: 640,
      targetWidths: [320, 640],
      formats: ["webp", "jpeg"],
    });
    assertEquals(result.fallback, "/.veryfront/optimized-images/photo-640w.jpeg");
    assertEquals(result.sources[0], { format: "webp", type: "image/webp", srcSet: webp });
  });
  it("keeps an external URL intact without inventing responsive candidates", () => {
    const src = "https://example.test/cover.jpg?version=1";
    assertEquals(useOptimizedImage(src, { width: 640 }), { fallback: src, sources: [] });
    const tree: DocumentFragment = JSDOM.fragment(
      renderToString(<SimpleOptimizedImage {...photo} src={src} />),
    );
    const image = tree.querySelector("img")!;
    assertEquals(image.getAttribute("src"), src);
    assert(!image.hasAttribute("srcset"));
    assert(!image.hasAttribute("sizes"));
  });
  it("makes a clickable single-format image focusable and supplies its responsive candidates", () => {
    const tree: DocumentFragment = JSDOM.fragment(
      renderToString(<SimpleOptimizedImage {...photo} onClick={() => {}} />),
    );
    const image = tree.querySelector("img")!;
    assertEquals(image.getAttribute("role"), "button");
    assertEquals(image.tabIndex, 0);
    assertEquals(image.srcset, webp);
    assertEquals(image.getAttribute("src"), "/.veryfront/optimized-images/photo-640w.webp");
  });
  it("rounds a background up to an emitted width and honors style overrides", () => {
    const html = renderToString(
      <OptimizedBackgroundImage
        src={photo.src}
        width={640}
        targetWidths={[320, 640]}
        size={321}
        style={{ backgroundSize: "contain" }}
      >
        Caption
      </OptimizedBackgroundImage>,
    );
    assertStringIncludes(html, "/.veryfront/optimized-images/photo-640w.webp");
    assertStringIncludes(html, "background-size:contain");
    assertStringIncludes(html, "Caption");
  });
  it("uses the original background without intrinsic dimensions", () => {
    const html = renderToString(<OptimizedBackgroundImage src={photo.src} />);
    assertStringIncludes(html, photo.src);
  });
});
