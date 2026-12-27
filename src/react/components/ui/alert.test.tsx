import { renderToString } from "react-dom/server";
import { assert, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { Alert, AlertContent, AlertIcon } from "./alert.tsx";

describe("Alert", () => {
  it("uses the theme foreground in both color modes", () => {
    const html = renderToString(
      <Alert variant="error">
        <AlertIcon>!</AlertIcon>
        <AlertContent>Something went wrong</AlertContent>
      </Alert>,
    );

    assertStringIncludes(html, "text-[var(--foreground)]");
    assert(
      !html.includes("dark:text-[var(--background)]"),
      "dark alerts should keep the dark theme foreground on the dark error surface",
    );
  });

  it("draws every variant as Studio's tan notice: one fill, no border", () => {
    // A failure reads as a neutral notice; the icon and copy carry the severity.
    for (const variant of ["default", "warning", "error", "success"] as const) {
      const html = renderToString(<Alert variant={variant}>hi</Alert>);
      assertStringIncludes(html, "bg-[var(--alert-info-bg)]");
      assert(!html.includes("bg-transparent"), `${variant} alert keeps its fill`);
      assert(!/\bborder\b|border-\[/.test(html), `${variant} alert should have no border`);
      assert(!/alert-(error|warning|success)-bg/.test(html), `${variant} alert should not tint`);
    }
  });

  it("tells assistive technology the severity the look no longer shows", () => {
    const roles = {
      default: "status",
      success: "status",
      text: "status",
      warning: "alert",
      error: "alert",
    } as const;
    for (const [variant, role] of Object.entries(roles)) {
      const html = renderToString(<Alert variant={variant as keyof typeof roles}>hi</Alert>);
      assertStringIncludes(html, `role="${role}"`, `${variant} alert`);
    }
  });

  it("lets a role prop override the variant's role", () => {
    const html = renderToString(<Alert variant="error" role="status">hi</Alert>);
    assertStringIncludes(html, 'role="status"');
    assert(!html.includes('role="alert"'), "only the given role is rendered");
  });

  it("draws the text variant as a soft line with no fill or padding", () => {
    const html = renderToString(<Alert variant="text">hi</Alert>);
    assertStringIncludes(html, "text-[var(--soft)]");
    assert(
      !/alert-info-bg|px-4|py-2\.5|rounded-md|text-\[var\(--foreground\)\]/.test(html),
      "no box classes leak in",
    );
  });
});
