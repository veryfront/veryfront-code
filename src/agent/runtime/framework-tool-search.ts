import { isProxyWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";
import {
  filterPrivateArray,
  joinPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { privateTextTrim } from "#veryfront/security/private-text.ts";
import {
  createToolExposureCheckpoint,
  listToolExposure,
  loadToolExposureNames,
  parseToolSearchNames,
  readListedToolExposureContract,
  readStepToolExposure,
  reserveStepToolNames,
  searchToolExposure,
  searchToolExposureMetadata,
  type ToolExposureContract,
  type ToolExposurePlan,
  type ToolExposureState,
  type ToolInventoryPage,
  type ToolMetadataSearchResult,
  type ToolNamesLoadResult,
  type ToolSearchMatch,
  type ToolSearchResult,
} from "./tool-exposure.ts";
import { withToolSignatures } from "./tool-signature.ts";

const IntrinsicReflectApply = Reflect.apply;
const IntrinsicSetHas = Set.prototype.has;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;

const TOOL_SEARCH_NEXT_STEP_NAME_LIMIT = 5;

function toolSearchMissNextStep(
  result: ToolSearchResult | ToolMetadataSearchResult,
  fallback: string,
): string {
  return ObjectHasOwn(result, "suggestedGroup")
    ? `No executable tool matched. Try veryfront__tool_search with query: "${result.suggestedGroup}".`
    : fallback;
}

function toolSearchLoadedNextStep(matches: readonly ToolSearchMatch[]): string {
  let names = "";
  let listed = 0;
  for (let index = 0; index < matches.length; index++) {
    if (!ObjectHasOwn(matches, index)) continue;
    const match = matches[index]!;
    if (match.status !== "loaded") continue;
    if (listed === TOOL_SEARCH_NEXT_STEP_NAME_LIMIT) {
      names += ", and more";
      break;
    }
    names += `${listed === 0 ? "" : ", "}"${match.name}"`;
    listed += 1;
  }
  return `Loaded tools: ${names}. Use the tool definitions supplied on the next model call. Call the matching loaded tool directly; no separate schema lookup is needed.`;
}

function quotedToolNames(names: readonly string[], conjunction: "and" | "or"): string {
  let quoted = "";
  for (let index = 0; index < names.length; index++) {
    if (!ObjectHasOwn(names, index)) continue;
    const separator = index === 0 ? "" : index === names.length - 1 ? ` ${conjunction} ` : ", ";
    quoted += `${separator}"${names[index]}"`;
  }
  return quoted;
}

function toolSearchNamesNextStep(result: ToolNamesLoadResult): string {
  const steps: string[] = [];
  if (result.loadedCount > 0) pushPrivateArray(steps, toolSearchLoadedNextStep(result.matches));
  const available: string[] = [];
  for (let index = 0; index < result.matches.length; index++) {
    if (!ObjectHasOwn(result.matches, index)) continue;
    const match = result.matches[index]!;
    if (match.status === "available") pushPrivateArray(available, match.name);
  }
  if (available.length > 0) {
    pushPrivateArray(
      steps,
      `Already available: ${quotedToolNames(available, "and")}. Call them directly.`,
    );
  }
  if (result.notLoaded.length > 0) {
    pushPrivateArray(
      steps,
      `Not loaded within the current tool limit: ${
        quotedToolNames(result.notLoaded, "and")
      }. Load them in a later call once a loaded tool is no longer needed.`,
    );
  }
  if (result.notFound.length > 0) {
    pushPrivateArray(
      steps,
      `No authorized executable tool is named ${
        quotedToolNames(result.notFound, "or")
      }. Use search with a short capability phrase, or inventory: 'all', to find the exact name.`,
    );
  }
  return joinPrivateArray(steps, " ");
}

export type FrameworkToolSearchResult =
  | ToolSearchResult
  | ToolInventoryPage
  | ToolMetadataSearchResult
  | ToolNamesLoadResult
  | (ToolSearchResult & { contract: ToolExposureContract });

const TOOL_SEARCH_MODES = ["schema", "search", "inventory", "names", "query"] as const;
const TOOL_SEARCH_INVENTORY_OPTIONS = ["domain", "resource", "cursor", "limit"] as const;

export function readToolSearchArg(args: Record<string, unknown>, key: string): unknown {
  const property = ObjectGetOwnPropertyDescriptor(args, key);
  if (!property) return undefined;
  if (!ObjectHasOwn(property, "value")) {
    throw new Error("veryfront__tool_search requires data properties");
  }
  return property.value;
}

function hasToolSearchArg(args: Record<string, unknown>, key: string): boolean {
  return readToolSearchArg(args, key) !== undefined;
}

export function executeFrameworkToolSearch(input: {
  args: Record<string, unknown>;
  plan: ToolExposurePlan;
  state: ToolExposureState;
}): {
  result: FrameworkToolSearchResult & { nextStep: string };
  checkpoint: ReturnType<typeof createToolExposureCheckpoint>;
} {
  if (isProxyWithoutHooks(input.args)) {
    throw new Error("veryfront__tool_search requires data properties");
  }
  // The provider schema has no root combinator, so enforce exactly one mode here.
  const modes = filterPrivateArray(
    TOOL_SEARCH_MODES,
    (mode) => hasToolSearchArg(input.args, mode),
  );
  if (modes.length !== 1) {
    throw new Error(
      `veryfront__tool_search requires exactly one of schema, search, inventory, names, or query; received ${
        modes.length === 0 ? "none" : joinPrivateArray(modes, ", ")
      }`,
    );
  }
  const inventoryOptions = filterPrivateArray(
    TOOL_SEARCH_INVENTORY_OPTIONS,
    (option) => hasToolSearchArg(input.args, option),
  );
  if (modes[0] !== "inventory" && inventoryOptions.length > 0) {
    throw new Error(
      `veryfront__tool_search ${
        joinPrivateArray(inventoryOptions, ", ")
      } applies only with inventory`,
    );
  }
  // Every call of one assistant turn runs against the same step plan, so read
  // it as the earlier calls of the turn have left it.
  const { available, deferred } = readStepToolExposure({ plan: input.plan, state: input.state });
  const reserveAvailable = (matches: readonly { name: string; status: string }[]) =>
    reserveStepToolNames({
      plan: input.plan,
      state: input.state,
      names: mapPrivateArray(
        filterPrivateArray(matches, (match) => match.status === "available"),
        (match) => match.name,
      ),
    });
  const checkpoint = () => createToolExposureCheckpoint(input.plan.authorized, input.state);
  const proxyCallGuidance =
    "Call provider-native tools, agent invocation tools and framework form_input/load_skill controls directly when exposed. Call discovered server tools with veryfront__tool_call using their exact name and input; validation runs on the server.";
  if (modes[0] === "search") {
    const phrase = readToolSearchArg(input.args, "search");
    const query = typeof phrase === "string" ? privateTextTrim(phrase) : "";
    if (!query) {
      throw new Error(
        "veryfront__tool_search search requires a non-empty capability phrase string",
      );
    }
    const result = searchToolExposureMetadata({
      query,
      authorized: deferred,
      available,
    });
    reserveAvailable(result.matches);
    let nextStep = result.miss
      ? toolSearchMissNextStep(
        result,
        "No executable tool matched. Use inventory to browse authorized tool names. A project resource title is not a tool name.",
      )
      : "Signatures summarize inputs. Call available tools directly. To load a deferred tool for the next step, pass its exact name as query.";
    if (input.plan.proxy && !result.miss) {
      nextStep =
        "Preview only: this does not discover or load tools. Use names or query to discover a target first. " +
        proxyCallGuidance;
    }
    if (result.remaining !== undefined && result.remaining > 0) {
      nextStep +=
        " More matches remain. Try a narrower search or browse inventory: 'all' with nextCursor. For groups, use query to load successive batches.";
    }
    return {
      result: {
        ...result,
        matches: withToolSignatures(result.matches, available, deferred),
        nextStep,
      },
      checkpoint: checkpoint(),
    };
  }
  if (input.plan.proxy && modes[0] === "schema") {
    throw new Error("Proxy tools use signatures, not schema loading");
  }
  if (modes[0] === "schema") {
    const name = readToolSearchArg(input.args, "schema");
    if (typeof name !== "string" || !name) {
      throw new Error("veryfront__tool_search schema requires one exact tool name string");
    }
    const contract = readListedToolExposureContract({ name, authorized: input.plan.authorized });
    if (contract === undefined) {
      return {
        result: {
          matches: [],
          resultCount: 0,
          loadedCount: 0,
          miss: true,
          nextStep:
            "No authorized executable tool has that exact name. Use search or inventory to find one, then use schema with an exact returned name.",
        },
        checkpoint: checkpoint(),
      };
    }
    const result = searchToolExposure({
      query: contract.name,
      authorized: filterPrivateArray(deferred, (tool) => tool.name === contract.name),
      available: filterPrivateArray(available, (tool) => tool.name === contract.name),
      state: input.state,
      maxLoadedTools: input.plan.maxLoadedTools,
      step: input.plan,
    });
    // Read from the result, not the step plan: an earlier call in this step can
    // have evicted a tool the plan still lists as visible.
    const isAvailable = somePrivateArray(
      result.matches,
      (match) => match.name === contract.name && match.status === "available",
    );
    return {
      result: {
        ...result,
        contract,
        nextStep: isAvailable
          ? "This tool is already available. Call it with this input schema. The output schema is the declared result contract, or null when absent."
          : result.loadedCount > 0
          ? "This tool is loaded for the next step. Call it with this input schema. The output schema is the declared result contract, or null when absent."
          : "These are the exact declared schemas, but the tool could not be loaded within the current tool limit.",
      },
      checkpoint: checkpoint(),
    };
  }
  if (modes[0] === "inventory") {
    const scope = readToolSearchArg(input.args, "inventory");
    const cursor = readToolSearchArg(input.args, "cursor");
    const limit = readToolSearchArg(input.args, "limit");
    const domain = readToolSearchArg(input.args, "domain");
    const resource = readToolSearchArg(input.args, "resource");
    if (scope !== "all" && scope !== "platform") {
      throw new Error(
        'veryfront__tool_search inventory must be "all" or "platform"; pass domain, resource, cursor, and limit as top-level fields',
      );
    }
    if (domain !== undefined && typeof domain !== "string") {
      throw new Error("Invalid tool inventory domain");
    }
    if (resource !== undefined && typeof resource !== "string") {
      throw new Error("Invalid tool inventory resource");
    }
    if (cursor !== undefined && typeof cursor !== "string") {
      throw new Error("Invalid tool inventory cursor");
    }
    if (limit !== undefined && typeof limit !== "number") {
      throw new Error("Invalid tool inventory limit");
    }
    const result = listToolExposure({
      authorized: deferred,
      available,
      cursor,
      limit,
      scope,
      domain,
      resource,
    });
    const inventoryNextStep = input.plan.proxy
      ? "Inventory does not discover or load tools. Use names or query with a returned exact name first. " +
        proxyCallGuidance + " Pass nextPageInput unchanged to browse the next page."
      : "These are executable tool names, not project definitions. Call available tools directly; use schema with one exact deferred name to load its input schema for the next step. Pass nextPageInput unchanged to browse the next page. A null nextPageInput means the inventory is complete.";
    reserveAvailable(result.matches);
    return {
      result: {
        ...result,
        nextStep: result.invalidFilter
          ? "No authorized tool has that filter value. Use one of allowedValues, or pass restartInput unchanged to browse without domain and resource filters."
          : inventoryNextStep,
      },
      checkpoint: checkpoint(),
    };
  }
  if (modes[0] === "names") {
    const result = loadToolExposureNames({
      names: parseToolSearchNames(readToolSearchArg(input.args, "names")),
      authorized: deferred,
      available,
      state: input.state,
      maxLoadedTools: input.plan.maxLoadedTools,
      // Every call of one assistant turn runs against the same step plan.
      step: input.plan,
    });
    return {
      result: {
        ...result,
        matches: withToolSignatures(result.matches, available, deferred),
        nextStep: input.plan.proxy ? proxyCallGuidance : toolSearchNamesNextStep(result),
      },
      checkpoint: checkpoint(),
    };
  }
  const phrase = readToolSearchArg(input.args, "query");
  const query = typeof phrase === "string" ? privateTextTrim(phrase) : "";
  if (!query) {
    throw new Error('veryfront__tool_search requires a non-empty "query" string');
  }
  const result: ToolSearchResult = searchToolExposure({
    query,
    authorized: deferred,
    available,
    state: input.state,
    maxLoadedTools: input.plan.maxLoadedTools,
    step: input.plan,
  });
  let nextStep: string;
  if (input.plan.proxy && result.matches.length > 0) {
    nextStep = proxyCallGuidance;
  } else if (result.loadedCount > 0) {
    nextStep = toolSearchLoadedNextStep(result.matches);
  } else if (somePrivateArray(result.matches, (match) => match.status === "available")) {
    nextStep =
      "Matching candidates are already available. A search match does not establish that a tool can perform the request; check its contract before calling it.";
  } else if (result.notLoaded !== undefined) {
    nextStep =
      "A matching tool could not be loaded within the current tool limit. Continue with the available tools, or load it by exact name in a later step.";
  } else if (
    somePrivateArray(
      deferred,
      (tool) => !IntrinsicReflectApply(IntrinsicSetHas, input.state.loadedToolNames, [tool.name]),
    )
  ) {
    nextStep = toolSearchMissNextStep(
      result,
      "No executable tool matched this query. Use veryfront__tool_search with inventory: 'all' to browse authorized tool names, then use schema with one exact name. A project resource title is not a tool name.",
    );
  } else {
    nextStep = "Continue with the available tools or answer without a tool.";
  }
  if (input.plan.proxy && result.matches.length === 0) {
    nextStep = toolSearchMissNextStep(
      result,
      "No executable tool matched. Browse inventory or search an exact authorized name before calling a tool.",
    );
  }
  if (result.remaining !== undefined && result.remaining > 0) {
    nextStep += result.notLoaded?.length
      ? " More group members remain, but the current tool limit prevents loading them. Browse inventory: 'all' for their names."
      : " More group members remain. Repeat this query on the next model step to load the next batch.";
  }
  return {
    result: {
      ...result,
      matches: withToolSignatures(result.matches, available, deferred),
      nextStep,
    },
    checkpoint: checkpoint(),
  };
}
