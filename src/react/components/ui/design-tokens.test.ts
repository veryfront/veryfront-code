import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import {
  generateTokenCSS,
  UI_SCOPE_ALIAS_ATTRIBUTE,
  UI_SCOPE_ATTRIBUTE,
  UI_SCOPE_SELECTOR,
} from "./design-tokens.ts";

/**
 * Split the generated sheet at the dark media query. `assertStringIncludes` over
 * the whole string only proves a value appears SOMEWHERE, which stays green if
 * the light and dark palettes are swapped; every colour assertion below names
 * the mode it belongs to instead.
 */

interface RgbColor {
  red: number;
  green: number;
  blue: number;
}

function channelToLinear(channel: number): number {
  const normalized = channel / 255;
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: RgbColor): number {
  return 0.2126 * channelToLinear(color.red) +
    0.7152 * channelToLinear(color.green) +
    0.0722 * channelToLinear(color.blue);
}

function contrastRatio(left: RgbColor, right: RgbColor): number {
  const leftLuminance = relativeLuminance(left);
  const rightLuminance = relativeLuminance(right);
  const lighter = Math.max(leftLuminance, rightLuminance);
  const darker = Math.min(leftLuminance, rightLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function alphaComposite(foreground: RgbColor, background: RgbColor, alpha: number): RgbColor {
  return {
    red: foreground.red * alpha + background.red * (1 - alpha),
    green: foreground.green * alpha + background.green * (1 - alpha),
    blue: foreground.blue * alpha + background.blue * (1 - alpha),
  };
}

function hexToRgb(hex: string): RgbColor {
  const digits = hex.replace("#", "");
  return {
    red: parseInt(digits.slice(0, 2), 16),
    green: parseInt(digits.slice(2, 4), 16),
    blue: parseInt(digits.slice(4, 6), 16),
  };
}

/**
 * Read a token's declared value out of one colour-mode slice of the sheet,
 * following a single `var(--other)` indirection so dark-mode aliases resolve to
 * the hex they point at. Asserting against the generated CSS (rather than a
 * second copy of the palette) keeps the contrast checks honest when a value
 * moves.
 */
function tokenValue(css: string, token: string): string {
  const declaration = css.match(new RegExp(`${token}:([^;}]+)`));
  assert(declaration, `${token} is declared in this colour mode`);
  const value = declaration[1].trim();
  const alias = value.match(/^var\((--[\w-]+)\)$/);
  return alias ? tokenValue(css, alias[1]) : value;
}

/** The surfaces a status graphic can sit on, read from the sheet it belongs to. */
function surfaces(css: string): Record<string, RgbColor> {
  return Object.fromEntries(
    ["--muted", "--background", "--secondary", "--accent"].map((
      token,
    ) => [token, hexToRgb(tokenValue(css, token))]),
  );
}

/** The status families that have a graphic-only companion token. */
const STATUS_FAMILIES = ["neutral", "info", "success", "warning", "error"] as const;

/** WCAG 1.4.11: graphical objects need 3:1 against every adjacent colour. */
const NON_TEXT_CONTRAST = 3;

const TEMPLATE_LIGHT_INPUT = { red: 255, green: 255, blue: 255 };
const TEMPLATE_LIGHT_FOREGROUND = { red: 40, green: 40, blue: 40 };
const TEMPLATE_DARK_INPUT = { red: 24, green: 24, blue: 24 };
const TEMPLATE_DARK_FOREGROUND = { red: 255, green: 255, blue: 255 };

function splitByColorMode(): { light: string; dark: string } {
  const css = generateTokenCSS();
  const darkIndex = css.indexOf("@media(prefers-color-scheme:dark)");
  assert(darkIndex > 0, "the dark media query follows the light rule");
  return { light: css.slice(0, darkIndex), dark: css.slice(darkIndex) };
}

// The token scope migration is dual-scope: `[data-vf-ui]` is canonical, and
// `[data-vf-chat]` stays a working compat alias. These tests lock in that every
// generated rule matches BOTH scopes so no existing consumer breaks.
describe("design-tokens dual scope", () => {
  it("exposes the canonical + alias attributes and a combined selector", () => {
    assertEquals(UI_SCOPE_ATTRIBUTE, "data-vf-ui");
    assertEquals(UI_SCOPE_ALIAS_ATTRIBUTE, "data-vf-chat");
    // Canonical first — the order portal `closest()` lookups prefer.
    assertEquals(UI_SCOPE_SELECTOR, "[data-vf-ui],[data-vf-chat]");
  });

  it("scopes every token rule to both [data-vf-ui] and [data-vf-chat]", () => {
    const css = generateTokenCSS();

    // Base token rule matches both scopes...
    assertStringIncludes(css, "[data-vf-ui],[data-vf-chat]{font-family:");
    // ...as does the button-cursor rule...
    assertStringIncludes(css, "[data-vf-ui] button,[data-vf-chat] button{cursor:pointer;}");
    // ...and the dark-mode paths (media query + class/data-theme selectors).
    assertStringIncludes(
      css,
      "@media(prefers-color-scheme:dark){[data-vf-ui]:not([data-vf-theme]),[data-vf-chat]:not([data-vf-theme]){",
    );
    assertStringIncludes(css, ".dark [data-vf-ui]:not([data-vf-theme])");
    assertStringIncludes(css, ".dark [data-vf-chat]:not([data-vf-theme])");

    // Tokens never leak to :root (host tokens must win).
    assert(!css.includes(":root{"), "design tokens must stay scoped, never on :root");
  });

  it("keeps dark tokens gated behind :not([data-vf-theme]) for both scopes", () => {
    const css = generateTokenCSS();
    // A surface that pins its own theme via [data-vf-theme] opts out of the
    // ambient dark rules — true for the alias scope too.
    assertStringIncludes(css, '[data-theme="dark"][data-vf-chat]:not([data-vf-theme])');
    assertStringIncludes(css, '[data-theme="dark"][data-vf-ui]:not([data-vf-theme])');
  });

  it("uses Studio's colour values (styles/styles.css), matched by meaning", () => {
    const { light, dark } = splitByColorMode();
    // Framework name → Studio name: --secondary is Studio's white --surface,
    // --accent its tan --secondary / --raised, --tertiary its --raised-oncard,
    // --outline-border its --border.
    const studioLight = {
      "--foreground": "#282828",
      "--status-neutral": "#ADADAA",
      "--status-info": "#00A3F4",
      "--status-success": "#6FB57C",
      "--status-warning": "#F5BA67",
      "--status-error": "#E06E7B",
      "--alert-info-bg": "var(--accent)",
      "--edge": "oklch(from var(--foreground) l c h / 0.1)",
      "--edge-medium": "oklch(from var(--foreground) l c h / 0.14)",
      "--primary-foreground": "#FFFFFF",
    };
    const studioDark = {
      "--background": "#242424",
      "--foreground": "#FFFFFF",
      "--primary": "#E8E6DB",
      "--secondary": "#282828",
      "--tertiary": "#333333",
      "--accent": "#333333",
      "--outline-border": "#434343",
      "--status-error": "#FF8A92",
      "--destructive": "var(--status-error)",
      "--edge": "oklch(from var(--foreground) l c h / 0.08)",
      "--alert-info-bg": "#333333",
      "--alert-error-bg": "color-mix(in srgb,var(--alert-error-border) 16%,var(--secondary))",
      "--code-bg": "#181818",
      "--input-bg": "var(--code-bg)",
      "--primary-foreground": "#434343",
      "--dialog": "var(--secondary)",
      "--drawer": "var(--secondary)",
    };
    for (const [name, value] of Object.entries(studioLight)) {
      assertStringIncludes(light, `${name}:${value};`, `light ${name} is Studio's ${value}`);
    }
    for (const [name, value] of Object.entries(studioDark)) {
      assertStringIncludes(dark, `${name}:${value};`, `dark ${name} is Studio's ${value}`);
    }
  });

  it("keeps the destructive fill dark in both modes, so its white label stays legible", () => {
    const { light, dark } = splitByColorMode();
    // Studio: --destructive turns soft red text in dark mode; the filled action
    // uses --destructive-solid, which stays #D40C1A for the white label.
    assertStringIncludes(light, "--destructive-solid:#D40C1A;");
    assertStringIncludes(dark, "--destructive-solid:#D40C1A;");
    assertStringIncludes(dark, "--destructive:var(--status-error);");
  });

  it("keeps light alert fills and provides dark-mode alert surfaces", () => {
    const { light, dark } = splitByColorMode();

    // Studio: the info alert is the tan in both modes; the others mix their
    // border colour into the dark surface.
    assertStringIncludes(light, "--alert-info-bg:var(--accent)");
    assertStringIncludes(dark, "--alert-info-bg:#333333");
    for (
      const [variant, hex] of Object.entries({
        warning: "#F1E3CD",
        error: "#ECD3D1",
        success: "#D4E2D2",
      })
    ) {
      assertStringIncludes(
        light,
        `--alert-${variant}-bg:${hex}`,
        `the hex ${variant} alert fill belongs to the light rule`,
      );
      assert(
        !light.includes(`--alert-${variant}-bg:color-mix`),
        `the light rule must not carry the dark-mode ${variant} alert fill`,
      );
      assertStringIncludes(
        dark,
        `--alert-${variant}-bg:color-mix(in srgb,var(--alert-${variant}-border) 16%,var(--secondary))`,
        `the color-mix ${variant} alert fill belongs to the dark rules`,
      );
    }
  });

  it("keeps input placeholders on the readable semantic token", () => {
    const { light, dark } = splitByColorMode();

    assertStringIncludes(
      light,
      "--input-placeholder:var(--soft)",
      "light controls use the readable placeholder token",
    );
    assertStringIncludes(
      dark,
      "--input-placeholder:var(--soft)",
      "dark controls use the readable placeholder token",
    );

    const lightPlaceholder = alphaComposite(
      TEMPLATE_LIGHT_FOREGROUND,
      TEMPLATE_LIGHT_INPUT,
      0.7,
    );
    const lightFaintPlaceholder = alphaComposite(
      TEMPLATE_LIGHT_FOREGROUND,
      TEMPLATE_LIGHT_INPUT,
      0.25,
    );
    const darkPlaceholder = alphaComposite(
      TEMPLATE_DARK_FOREGROUND,
      TEMPLATE_DARK_INPUT,
      0.7,
    );
    const darkFaintPlaceholder = alphaComposite(
      TEMPLATE_DARK_FOREGROUND,
      TEMPLATE_DARK_INPUT,
      0.25,
    );

    assert(
      contrastRatio(lightPlaceholder, TEMPLATE_LIGHT_INPUT) >= 4.5,
      "light template placeholder stays above normal-text contrast",
    );
    assert(
      contrastRatio(darkPlaceholder, TEMPLATE_DARK_INPUT) >= 4.5,
      "dark template placeholder stays above normal-text contrast",
    );
    assert(
      contrastRatio(lightFaintPlaceholder, TEMPLATE_LIGHT_INPUT) < 4.5,
      "the old light faint placeholder did not meet normal-text contrast",
    );
    assert(
      contrastRatio(darkFaintPlaceholder, TEMPLATE_DARK_INPUT) < 4.5,
      "the old faint placeholder did not meet normal-text contrast",
    );
  });

  it("ships a border token for every alert fill, in both color modes", () => {
    const { light, dark } = splitByColorMode();

    // `Alert` resolves `border-[var(--alert-*-border)]`. A fill without its
    // border token would leave the border color invalid and fall back to
    // currentColor, so the pairs must stay in lockstep - and each value must
    // land in the color mode it was authored for.
    for (
      const [variant, hex] of Object.entries({
        warning: "#F5BA67",
        error: "#E06E7B",
        success: "#6FB57C",
        info: "#ADADAA",
      })
    ) {
      assertStringIncludes(
        light,
        `--alert-${variant}-border:${hex}`,
        `the hex ${variant} alert border belongs to the light rule`,
      );
      // Studio keeps the same border colours in dark mode.
      assertStringIncludes(
        dark,
        `--alert-${variant}-border:${hex}`,
        `the ${variant} alert border keeps Studio's colour in the dark rules`,
      );
    }
  });

  // WCAG 1.4.11 asks 3:1 of graphical objects. Studio's pastel `--status-*`
  // hues are authored to sit *behind text* (alert fills, badge pills), where
  // the text carries the contrast - as graphics they measure 1.5-2.9:1 in
  // light mode. The `-graphic` companions are the same hue darkened past 3:1,
  // and meter fills / status dots / success checks resolve those instead.
  describe("status graphics", () => {
    it("clears 3:1 on every light surface a graphic can sit on", () => {
      const { light } = splitByColorMode();
      const lightSurfaces = surfaces(light);

      for (const family of STATUS_FAMILIES) {
        const graphic = hexToRgb(tokenValue(light, `--status-${family}-graphic`));
        for (const [surface, background] of Object.entries(lightSurfaces)) {
          const ratio = contrastRatio(graphic, background);
          assert(
            ratio >= NON_TEXT_CONTRAST,
            `light --status-${family}-graphic on ${surface} is ${
              ratio.toFixed(2)
            }:1, below the ${NON_TEXT_CONTRAST}:1 WCAG 1.4.11 asks of graphics`,
          );
        }
      }
    });

    it("keeps the pastel base tokens, which is why the graphic tokens exist", () => {
      const { light } = splitByColorMode();
      const muted = surfaces(light)["--muted"];

      // The regression this guards: #5869 gave the framework Studio's pastels,
      // which is right for text-bearing fills and wrong for bare graphics. If a
      // base token ever clears 3:1 on its own, the split has been undone by
      // darkening the pastel - re-check the alert fills and badge pills before
      // relaxing this.
      for (const family of ["success", "warning", "error"] as const) {
        const base = hexToRgb(tokenValue(light, `--status-${family}`));
        assert(
          contrastRatio(base, muted) < NON_TEXT_CONTRAST,
          `light --status-${family} is a text-backing pastel, not a graphic colour`,
        );
      }
    });

    it("reuses the base hues in dark mode, where the pastels already pass", () => {
      const { dark } = splitByColorMode();
      const darkSurfaces = surfaces(dark);

      for (const family of STATUS_FAMILIES) {
        assertStringIncludes(
          dark,
          `--status-${family}-graphic:var(--status-${family})`,
          `the dark ${family} graphic aliases its base token`,
        );
        const graphic = hexToRgb(tokenValue(dark, `--status-${family}-graphic`));
        for (const [surface, background] of Object.entries(darkSurfaces)) {
          const ratio = contrastRatio(graphic, background);
          assert(
            ratio >= NON_TEXT_CONTRAST,
            `dark --status-${family}-graphic on ${surface} is ${
              ratio.toFixed(2)
            }:1, below ${NON_TEXT_CONTRAST}:1`,
          );
        }
      }
    });

    it("points --success at the graphic token the checks render", () => {
      const { light, dark } = splitByColorMode();

      // `StepIndicator` and `SkillBadge` draw their completed check with
      // `text-[var(--success)]` - a bare glyph, so it needs the graphic hue.
      assertStringIncludes(light, "--success:var(--status-success-graphic)");
      assertStringIncludes(dark, "--success:var(--status-success-graphic)");
    });
  });
});
