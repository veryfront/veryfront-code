import {
  ReflectApply,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
} from "./loader-intrinsics.ts";

function tokenizeNodeOptions(options: string | undefined): string[] {
  if (options === undefined || options.length === 0) return [];
  const tokens: string[] = [];
  let token = "";
  let quote = "";
  let escaped = false;
  const consumeEscape = (character: string): boolean => {
    if (escaped) {
      token += character;
      escaped = false;
      return true;
    }
    if (character === "\\" && quote === '"') {
      escaped = true;
      return true;
    }
    return false;
  };
  const consumeQuotedCharacter = (character: string): void => {
    if (character === quote) quote = "";
    else token += character;
  };
  const appendToken = (): void => {
    if (token.length > 0) {
      tokens[tokens.length] = token;
      token = "";
    }
  };
  for (let index = 0; index < options.length; index++) {
    const character = options[index]!;
    if (consumeEscape(character)) continue;
    if (quote !== "") {
      consumeQuotedCharacter(character);
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (
      character === " " || character === "\t" || character === "\r" || character === "\n"
    ) {
      appendToken();
      continue;
    }
    token += character;
  }
  if (escaped) token += "\\";
  appendToken();
  return tokens;
}

function matchesNodeBooleanOption(argument: string, option: string): boolean {
  return argument === option ||
    ReflectApply(StringPrototypeStartsWith, argument, [`${option}=`]) as boolean;
}

export function nodeConfigPackageConditions(
  execArgv: readonly string[],
  nodeOptions: string | undefined,
  moduleCondition: "import" | "require" | null,
  moduleSync: boolean,
): string[] {
  const customConditions: string[] = [];
  let addons = true;
  const appendCustom = (condition: string): void => {
    if (condition.length === 0) return;
    for (let index = 0; index < customConditions.length; index++) {
      if (customConditions[index] === condition) return;
    }
    customConditions[customConditions.length] = condition;
  };
  const consumeAddonOption = (argument: string): boolean => {
    if (matchesNodeBooleanOption(argument, "--no-addons")) {
      addons = false;
      return true;
    }
    if (matchesNodeBooleanOption(argument, "--addons")) {
      addons = true;
      return true;
    }
    return false;
  };
  const collect = (arguments_: readonly string[]): void => {
    let index = 0;
    while (index < arguments_.length) {
      const argument = arguments_[index++];
      if (argument === undefined) continue;
      if (consumeAddonOption(argument)) continue;
      if (
        argument === "-e" || argument === "--eval" || argument === "-p" ||
        argument === "--print"
      ) return;
      if (argument === "--conditions" || argument === "-C") {
        const condition = arguments_[index++];
        if (condition !== undefined) appendCustom(condition);
        continue;
      }
      if (ReflectApply(StringPrototypeStartsWith, argument, ["--conditions="]) as boolean) {
        appendCustom(ReflectApply(StringPrototypeSlice, argument, [13]) as string);
      }
    }
  };
  collect(tokenizeNodeOptions(nodeOptions));
  collect(execArgv);

  const conditions = ["node"];
  if (moduleCondition !== null) conditions[conditions.length] = moduleCondition;
  if (moduleSync) conditions[conditions.length] = "module-sync";
  if (addons) conditions[conditions.length] = "node-addons";
  for (let index = 0; index < customConditions.length; index++) {
    const condition = customConditions[index]!;
    let present = false;
    for (let conditionIndex = 0; conditionIndex < conditions.length; conditionIndex++) {
      if (conditions[conditionIndex] === condition) present = true;
    }
    if (!present) conditions[conditions.length] = condition;
  }
  return conditions;
}

/** @internal */
export function __getNodeConfigPackageConditionsForTests(
  execArgv: readonly string[],
  nodeOptions: string | undefined,
  moduleCondition: "import" | "require" = "import",
  moduleSync = false,
): string[] {
  return nodeConfigPackageConditions(execArgv, nodeOptions, moduleCondition, moduleSync);
}

/** @internal */
export function __getNodeConfigBundleConditionsForTests(
  execArgv: readonly string[],
  nodeOptions: string | undefined,
  moduleSync = false,
): string[] {
  return nodeConfigPackageConditions(execArgv, nodeOptions, null, moduleSync);
}
