import { snapshotThrowableDiagnostic } from "#veryfront/errors/safe-diagnostics.ts";
import { IMPORT_RESOLUTION_ERROR, INITIALIZATION_ERROR } from "#veryfront/errors/internal.ts";
import type { IsolatedSsrRenderer } from "#veryfront/extensions/rendering/index.ts";
import { withImportContextReset } from "#veryfront/platform/compat/import-context.ts";
import { isProxy } from "#veryfront/platform/compat/primordials/proxy.ts";
import { includesExpectedKey } from "./worker-request-validation.ts";

// Capture the intrinsics before a renderer or project module can replace them.
const apply = Reflect.apply;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const isArray = Array.isArray;
const NativeError = Error;
const NativeTypeError = TypeError;
const objectFreeze = Object.freeze;
const objectKeys = Object.keys;
const objectPrototype = Object.prototype;
const ownKeys = Reflect.ownKeys;

function rendererBoundaryError(stage: "import" | "initialization", cause: unknown): Error {
  const diagnostic = snapshotThrowableDiagnostic(cause);
  const message = diagnostic
    ? `Isolated SSR renderer extension ${stage} failed: ${diagnostic}`
    : `Isolated SSR renderer extension ${stage} failed`;
  return (stage === "import" ? IMPORT_RESOLUTION_ERROR : INITIALIZATION_ERROR).create({
    message,
    cause: diagnostic || "Unknown error",
  });
}

function snapshotIsolatedSsrRenderer(value: unknown): Readonly<IsolatedSsrRenderer> {
  if (
    value === null ||
    typeof value !== "object" ||
    isProxy(value) ||
    isArray(value)
  ) {
    throw new NativeTypeError("Isolated SSR renderer factory must return a plain object");
  }
  const prototype = getPrototypeOf(value);
  if (prototype !== objectPrototype && prototype !== null) {
    throw new NativeTypeError("Isolated SSR renderer factory must return a plain object");
  }

  const renderer = value as Record<string, unknown>;
  const keys = objectKeys(renderer);
  const reflectedKeys = ownKeys(renderer);
  const hasReact = includesExpectedKey(keys, "react");
  const expectedKeyCount = hasReact ? 3 : 2;
  if (
    keys.length !== expectedKeyCount ||
    reflectedKeys.length !== expectedKeyCount ||
    !includesExpectedKey(keys, "createElement") ||
    !includesExpectedKey(keys, "renderToReadableStream")
  ) {
    throw new NativeTypeError(
      'Isolated SSR renderer must contain only "createElement", "renderToReadableStream" and an optional "react"',
    );
  }

  const createElementDescriptor = getOwnPropertyDescriptor(renderer, "createElement");
  const renderDescriptor = getOwnPropertyDescriptor(renderer, "renderToReadableStream");
  if (
    !createElementDescriptor?.enumerable ||
    !("value" in createElementDescriptor) ||
    typeof createElementDescriptor.value !== "function" ||
    isProxy(createElementDescriptor.value)
  ) {
    throw new NativeTypeError(
      "Isolated SSR renderer createElement must be a non-proxy function data property",
    );
  }
  if (
    !renderDescriptor?.enumerable ||
    !("value" in renderDescriptor) ||
    typeof renderDescriptor.value !== "function" ||
    isProxy(renderDescriptor.value)
  ) {
    throw new NativeTypeError(
      "Isolated SSR renderer renderToReadableStream must be a non-proxy function data property",
    );
  }

  let react: unknown;
  if (hasReact) {
    const reactDescriptor = getOwnPropertyDescriptor(renderer, "react");
    react = reactDescriptor && "value" in reactDescriptor ? reactDescriptor.value : undefined;
    if (
      !reactDescriptor?.enumerable ||
      react === null ||
      typeof react !== "object" ||
      isProxy(react) ||
      typeof (getOwnPropertyDescriptor(react, "createElement")?.value) !== "function"
    ) {
      throw new NativeTypeError(
        "Isolated SSR renderer react must be a non-proxy React namespace data property",
      );
    }
  }

  return objectFreeze({
    createElement: createElementDescriptor.value as IsolatedSsrRenderer["createElement"],
    renderToReadableStream: renderDescriptor.value as IsolatedSsrRenderer["renderToReadableStream"],
    ...(hasReact ? { react } : {}),
  });
}

/** The renderer of the React that the host prepared. It loads before any project module. */
async function initializeReactRenderer(moduleUrl: string): Promise<Readonly<IsolatedSsrRenderer>> {
  try {
    const { createReactSsrRendererFactory } = await import(
      "#veryfront/extensions/rendering/react-ssr-renderer.ts"
    );
    const modules = await withImportContextReset(moduleUrl, (address) => import(address));
    return snapshotIsolatedSsrRenderer(createReactSsrRendererFactory(modules)());
  } catch (cause) {
    throw rendererBoundaryError("import", cause);
  }
}

export async function initializeIsolatedSsrRenderer({
  reactModuleUrl,
  isolatedSsrRendererModuleUrl,
}: {
  reactModuleUrl: string | null;
  isolatedSsrRendererModuleUrl: string | null;
}): Promise<Readonly<IsolatedSsrRenderer>> {
  if (reactModuleUrl !== null) return await initializeReactRenderer(reactModuleUrl);
  const moduleUrl = isolatedSsrRendererModuleUrl;
  if (moduleUrl === null) {
    throw new NativeError(
      "Missing isolated SSR renderer extension. Install and register @veryfront/ext-react-ssr",
    );
  }

  let rendererModule: unknown;
  try {
    rendererModule = await withImportContextReset(moduleUrl, (address) => import(address));
  } catch (cause) {
    throw rendererBoundaryError("import", cause);
  }

  if (
    rendererModule === null ||
    typeof rendererModule !== "object" ||
    isProxy(rendererModule)
  ) {
    throw new NativeTypeError("Isolated SSR renderer extension must export a module object");
  }
  const moduleRecord = rendererModule as Record<string, unknown>;
  const moduleKeys = objectKeys(moduleRecord);
  const moduleReflectedKeys = ownKeys(moduleRecord);
  if (
    moduleKeys.length !== 1 ||
    moduleKeys[0] !== "createIsolatedSsrRenderer" ||
    moduleReflectedKeys.length !== 2 ||
    moduleReflectedKeys[0] !== "createIsolatedSsrRenderer" ||
    moduleReflectedKeys[1] !== Symbol.toStringTag
  ) {
    throw new NativeTypeError(
      'Isolated SSR renderer extension must export only "createIsolatedSsrRenderer"',
    );
  }
  const factoryDescriptor = getOwnPropertyDescriptor(
    moduleRecord,
    "createIsolatedSsrRenderer",
  );
  if (
    !factoryDescriptor?.enumerable ||
    !("value" in factoryDescriptor) ||
    typeof factoryDescriptor.value !== "function" ||
    isProxy(factoryDescriptor.value)
  ) {
    throw new NativeTypeError(
      "Isolated SSR renderer extension factory must be a non-proxy function data property",
    );
  }

  let renderer: unknown;
  try {
    renderer = apply(factoryDescriptor.value, undefined, []);
  } catch (cause) {
    throw rendererBoundaryError("initialization", cause);
  }
  return snapshotIsolatedSsrRenderer(renderer);
}
