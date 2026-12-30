import { replacePrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { escapeHTML } from "#veryfront/html/html-escape.ts";
import { studioTargetOriginHelperSource } from "#veryfront/security/http/studio-origin-policy.ts";
import { getOperatorStudioOrigin } from "#veryfront/security/http/studio-operator-origin.ts";

const SCRIPT_LESS_THAN_ESCAPE = String.raw`\u003c`;

interface ErrorHtmlOptions {
  statusCode: number;
  title: string;
  /** Override the styled page's browser title without changing its heading. */
  documentTitle?: string;
  message: string;
  /** Optional path to display in error message */
  pathname?: string;
  /** Use simple unstyled HTML (for minimal fallback) */
  minimal?: boolean;
  /** Show the Veryfront logomark in a light, centred card. */
  branded?: boolean;
  /** One button under the message. Dropped unless `href` is a plain HTTPS URL. */
  action?: ErrorHtmlAction;
}

interface ErrorHtmlAction {
  label: string;
  href: string;
}

/** The link as it will be written, or nothing when it is not a plain HTTPS URL. */
function safeActionHref(href: string): string | undefined {
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function generateErrorHtml(options: ErrorHtmlOptions): string {
  if (options.minimal) {
    const { statusCode, title, message, pathname } = options;
    return generateMinimalErrorHtml(statusCode, title, message, pathname);
  }

  return generateStyledErrorHtml(options);
}

function generateStyledErrorHtml(options: ErrorHtmlOptions): string {
  const { statusCode, title, message, action } = options;
  const branded = options.branded === true;
  const documentTitle = options.documentTitle ?? `${statusCode} ${title} \u2014 Veryfront`;
  const errorMessage = title === "Not Found" ? `Page not found: ${message}` : message;

  // 4xx = warning (routing/config issue), 5xx = error (something broke)
  const errorType = statusCode >= 500 ? "error" : "warning";

  const actionHref = action ? safeActionHref(action.href) : undefined;
  const actionHtml = action && actionHref
    ? `\n    <a class="action" href="${escapeHTML(actionHref)}" target="_top" rel="noreferrer">${
      escapeHTML(action.label)
    }</a>`
    : "";
  const logomarkHtml = branded
    ? `<div class="logomark" role="img" aria-label="Veryfront"></div>\n    `
    : "";

  return `<!DOCTYPE html>
<html lang="en"${branded ? ' class="light"' : ""}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width">
  <link rel="icon" type="image/png" href="https://cdn.veryfront.com/images/veryfront-favicon.png">
  <title>${escapeHTML(documentTitle)}</title>
  <style>
    :root {
      --bg: #ffffff;
      --title: #374151;
      --message: #9ca3af;
    }
    /* Dark mode: system preference, .dark class, or data-theme="dark" */
    @media (prefers-color-scheme: dark) {
      :root:not(.light):not([data-theme="light"]) {
        --bg: #0d0e11;
        --title: #949A9F;
        --message: #6b7280;
      }
    }
    :root.dark, :root[data-theme="dark"] {
      --bg: #0d0e11;
      --title: #949A9F;
      --message: #6b7280;
    }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .container {
      text-align: center;
      padding: 2rem;
    }
    .title {
      margin: 0 0 0.75rem;
      font-size: 1.875rem;
      font-weight: 500;
      color: var(--title);
      letter-spacing: -0.025em;
    }
    .message {
      margin: 0;
      font-size: 1rem;
      color: var(--message);
    }
    .branded {
      max-width: 24rem;
      margin: 1rem;
      padding: 2.5rem 2rem;
      border: 1px solid #e5e7eb;
      border-radius: 1rem;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
    }
    .branded .title {
      font-size: 1.375rem;
      color: #111827;
    }
    .branded .message {
      font-size: 0.9375rem;
      line-height: 1.5;
      color: #6b7280;
    }
    .logomark {
      width: 2.5rem;
      height: 2.5rem;
      margin: 0 auto 1.5rem;
      border-radius: 50%;
      background: conic-gradient(from 180deg, #00A3F4 0deg, #DE84BC 102.125deg, #FC8F5D 192.127deg, #5BC1C3 264.822deg, #00A3F4 360deg);
    }
    .action {
      display: inline-block;
      margin-top: 1.5rem;
      padding: 0.625rem 1.25rem;
      border-radius: 0.5rem;
      background: #111827;
      color: #ffffff;
      font-size: 0.875rem;
      font-weight: 500;
      text-decoration: none;
    }
    .action:hover { background: #374151; }
    .action:focus-visible { outline: 2px solid #00A3F4; outline-offset: 2px; }
  </style>
</head>
<body>
  <div class="container${branded ? " branded" : ""}">
    ${logomarkHtml}<h1 class="title">${escapeHTML(title)}</h1>
    <p class="message">${escapeHTML(message)}</p>${actionHtml}
  </div>
  <script>
    ${studioTargetOriginHelperSource(getOperatorStudioOrigin())}
    if (window.parent !== window) {
      try {
        window.parent.postMessage({
          action: 'appUpdated',
          isInitialLoad: true,
          hasError: true,
          url: window.location.href,
          errors: [{
            type: '${errorType}',
            message: ${
    replacePrivateRegExp(/</g, JSON.stringify(errorMessage), SCRIPT_LESS_THAN_ESCAPE)
  }
          }]
        }, vfStudioTargetOrigin());
      } catch (e) { /* postMessage may fail in cross-origin iframes */ }
    }
  </script>
</body>
</html>`;
}

function generateMinimalErrorHtml(
  statusCode: number,
  title: string,
  message: string,
  pathname?: string,
): string {
  const fullMessage = pathname ? message.replace("{path}", ` "${pathname}"`) : message;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${statusCode} ${escapeHTML(title)}</title>
</head>
<body>
  <h1>${statusCode} ${escapeHTML(title)}</h1>
  <p>${escapeHTML(fullMessage)}</p>
</body>
</html>`;
}

export const ErrorPages = {
  notFound(pathname?: string, options: { branded?: boolean } = {}): string {
    return generateErrorHtml({
      statusCode: 404,
      title: "Not Found",
      documentTitle: options.branded === true ? undefined : "Not found",
      message: pathname
        ? `The page "${pathname}" could not be found.`
        : "The page you requested could not be found.",
      branded: options.branded,
    });
  },

  serverError(message?: string): string {
    return generateErrorHtml({
      statusCode: 500,
      title: "Internal Server Error",
      message: message ?? "Something went wrong while rendering this page.",
    });
  },

  undeployed(): string {
    return generateErrorHtml({
      statusCode: 404,
      title: "Not Yet Deployed",
      message: "This project has not been deployed yet.",
    });
  },

  /**
   * The signed-in visitor may not open this address. Says nothing about what
   * is behind it; the only way forward is to sign in with another account.
   */
  accessDenied(switchAccountUrl?: string): string {
    return generateErrorHtml({
      statusCode: 403,
      title: "You don't have access",
      message: "The account you're signed in with can't open this page.",
      branded: true,
      action: switchAccountUrl ? { label: "Switch account", href: switchAccountUrl } : undefined,
    });
  },

  memoryPressure(): string {
    return generateErrorHtml({
      statusCode: 503,
      title: "Service Temporarily Unavailable",
      message: "The server is experiencing high load. Please try again.",
    });
  },

  /** The page's own project code ran past its execution limit. */
  projectExecutionLimitExceeded(): string {
    return generateErrorHtml({
      statusCode: 504,
      title: "Execution Limit Exceeded",
      message: "This project's code exceeded its execution limit for this page.",
    });
  },

  /** The project's worker was restarted while it served this page. */
  projectWorkerRestarted(): string {
    return generateErrorHtml({
      statusCode: 503,
      title: "Project Worker Restarted",
      message:
        "This project's worker was restarted after its code exceeded an execution limit. Try again.",
    });
  },
};
