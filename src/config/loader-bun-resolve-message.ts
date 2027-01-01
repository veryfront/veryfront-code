import {
  getOwnPropertyDescriptor,
  getPrototypeOf,
  IntrinsicObjectPrototype,
  ownKeys,
  readDataDescriptorString,
  type RuntimeReflectionRecord,
  SymbolToPrimitive,
  SymbolToStringTag,
} from "./loader-intrinsics.ts";

function isBunResolveMessagePrototypeAccessor(
  descriptor: PropertyDescriptor | undefined,
  options: Readonly<{ hasSetter: boolean }>,
): boolean {
  return descriptor !== undefined &&
    typeof descriptor.get === "function" &&
    (options.hasSetter ? typeof descriptor.set === "function" : descriptor.set === undefined) &&
    descriptor.enumerable === true &&
    descriptor.configurable === false &&
    !("value" in descriptor);
}

function isBunResolveMessagePrototypeData(
  descriptor: PropertyDescriptor | undefined,
  options: Readonly<{
    type: "function" | "string";
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
    value?: string;
  }>,
): boolean {
  if (
    descriptor === undefined ||
    !("value" in descriptor) ||
    descriptor.writable !== options.writable ||
    descriptor.enumerable !== options.enumerable ||
    descriptor.configurable !== options.configurable ||
    typeof descriptor.value !== options.type
  ) {
    return false;
  }

  return options.value === undefined || descriptor.value === options.value;
}

function hasReducedBunResolveMessagePrototypeSurface(
  prototype: RuntimeReflectionRecord,
): boolean {
  const keys = ownKeys(prototype);
  if (keys.length !== 3) return false;

  let hasCode = false;
  let hasMessage = false;
  let hasName = false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (key === "code") {
      hasCode = true;
    } else if (key === "message") {
      hasMessage = true;
    } else if (key === "name") {
      hasName = true;
    } else {
      return false;
    }
  }

  return hasCode && hasMessage && hasName;
}

function hasNativeBunResolveMessagePrototypeSurface(
  prototype: RuntimeReflectionRecord,
): boolean {
  const keys = ownKeys(prototype);
  if (keys.length !== 15) return false;

  let hasCode = false;
  let hasColumn = false;
  let hasImportKind = false;
  let hasLevel = false;
  let hasLine = false;
  let hasMessage = false;
  let hasPosition = false;
  let hasReferrer = false;
  let hasSpecifier = false;
  let hasToJSON = false;
  let hasToString = false;
  let hasName = false;
  let hasConstructor = false;
  let hasToPrimitive = false;
  let hasToStringTag = false;

  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    switch (key) {
      case "code":
        hasCode = true;
        break;
      case "column":
        hasColumn = true;
        break;
      case "importKind":
        hasImportKind = true;
        break;
      case "level":
        hasLevel = true;
        break;
      case "line":
        hasLine = true;
        break;
      case "message":
        hasMessage = true;
        break;
      case "position":
        hasPosition = true;
        break;
      case "referrer":
        hasReferrer = true;
        break;
      case "specifier":
        hasSpecifier = true;
        break;
      case "toJSON":
        hasToJSON = true;
        break;
      case "toString":
        hasToString = true;
        break;
      case "name":
        hasName = true;
        break;
      case "constructor":
        hasConstructor = true;
        break;
      case SymbolToPrimitive:
        hasToPrimitive = true;
        break;
      case SymbolToStringTag:
        hasToStringTag = true;
        break;
      default:
        return false;
    }
  }

  if (
    !hasCode ||
    !hasColumn ||
    !hasImportKind ||
    !hasLevel ||
    !hasLine ||
    !hasMessage ||
    !hasPosition ||
    !hasReferrer ||
    !hasSpecifier ||
    !hasToJSON ||
    !hasToString ||
    !hasName ||
    !hasConstructor ||
    !hasToPrimitive ||
    !hasToStringTag
  ) {
    return false;
  }

  return isBunResolveMessagePrototypeAccessor(
    getOwnPropertyDescriptor(prototype, "column"),
    { hasSetter: false },
  ) &&
    isBunResolveMessagePrototypeAccessor(
      getOwnPropertyDescriptor(prototype, "importKind"),
      { hasSetter: false },
    ) &&
    isBunResolveMessagePrototypeAccessor(
      getOwnPropertyDescriptor(prototype, "level"),
      { hasSetter: false },
    ) &&
    isBunResolveMessagePrototypeAccessor(
      getOwnPropertyDescriptor(prototype, "line"),
      { hasSetter: false },
    ) &&
    isBunResolveMessagePrototypeAccessor(
      getOwnPropertyDescriptor(prototype, "position"),
      { hasSetter: false },
    ) &&
    isBunResolveMessagePrototypeAccessor(
      getOwnPropertyDescriptor(prototype, "referrer"),
      { hasSetter: false },
    ) &&
    isBunResolveMessagePrototypeAccessor(
      getOwnPropertyDescriptor(prototype, "specifier"),
      { hasSetter: false },
    ) &&
    isBunResolveMessagePrototypeData(getOwnPropertyDescriptor(prototype, "toJSON"), {
      type: "function",
      writable: true,
      enumerable: true,
      configurable: false,
    }) &&
    isBunResolveMessagePrototypeData(getOwnPropertyDescriptor(prototype, "toString"), {
      type: "function",
      writable: true,
      enumerable: true,
      configurable: false,
    }) &&
    isBunResolveMessagePrototypeData(
      getOwnPropertyDescriptor(prototype, "constructor"),
      {
        type: "function",
        writable: true,
        enumerable: false,
        configurable: true,
      },
    ) &&
    isBunResolveMessagePrototypeData(
      getOwnPropertyDescriptor(prototype, SymbolToPrimitive),
      {
        type: "function",
        writable: false,
        enumerable: false,
        configurable: true,
      },
    ) &&
    isBunResolveMessagePrototypeData(
      getOwnPropertyDescriptor(prototype, SymbolToStringTag),
      {
        type: "string",
        writable: false,
        enumerable: false,
        configurable: true,
        value: "ResolveMessage",
      },
    );
}

function hasBunResolveMessagePrototypeSurface(prototype: RuntimeReflectionRecord): boolean {
  return hasReducedBunResolveMessagePrototypeSurface(prototype) ||
    hasNativeBunResolveMessagePrototypeSurface(prototype);
}

export function isBunResolveMessageAccessorObject(value: RuntimeReflectionRecord): boolean {
  try {
    if (ownKeys(value).length !== 0) return false;
    if (getOwnPropertyDescriptor(value, "code") !== undefined) return false;
    if (getOwnPropertyDescriptor(value, "message") !== undefined) return false;

    const rawPrototype = getPrototypeOf(value);
    if (rawPrototype === null || getPrototypeOf(rawPrototype) !== IntrinsicObjectPrototype) {
      return false;
    }
    const prototype = rawPrototype as RuntimeReflectionRecord;
    if (!hasBunResolveMessagePrototypeSurface(prototype)) {
      return false;
    }
    if (
      !isBunResolveMessagePrototypeAccessor(
        getOwnPropertyDescriptor(prototype, "code"),
        { hasSetter: false },
      )
    ) {
      return false;
    }
    if (
      !isBunResolveMessagePrototypeAccessor(
        getOwnPropertyDescriptor(prototype, "message"),
        { hasSetter: true },
      )
    ) {
      return false;
    }

    const name = readDataDescriptorString(
      getOwnPropertyDescriptor(prototype, "name"),
    );
    return name === "ResolveMessage";
  } catch {
    return false;
  }
}
