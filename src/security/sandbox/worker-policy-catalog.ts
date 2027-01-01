import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import {
  WORKER_SKILL_CATALOG_MAX_ENTRIES,
  WORKER_SKILL_CATALOG_MAX_UTF8_BYTES,
} from "#veryfront/skill/limits.ts";
import type {
  WorkerSkillCatalog,
  WorkerSkillCatalogEntry,
} from "#veryfront/skill/worker-catalog.ts";
import {
  arrayElement,
  compareStrings,
  consumeStringBudget,
  createNullPrototypeRecord,
  type DataRecord,
  defineDataProperty,
  freezeObject,
  invalidWorkerRequest,
  matches,
  MAX_WORKER_RECORD_ENTRIES,
  MAX_WORKER_STRING_COLLECTION_VALUES,
  readDataProperty,
  readOptionalDataProperty,
  requireDenseArray,
  requirePlainDataRecord,
  requireRecordShape,
  requireString,
  snapshotStringArray,
  type StringSnapshotBudget,
} from "./worker-request-validation.ts";

const apply = Reflect.apply;
const NativeArray = Array;
const NativeSet = Set;
const NativeString = String;
const setAdd = Set.prototype.add;
const setHas = Set.prototype.has;
const arraySort = Array.prototype.sort;
const CANONICAL_POLICY_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_WORKER_POLICY_SEGMENT_CHARS = 256;
const MAX_WORKER_POLICY_UTF8_BYTES = 1024 * 1024;

function createFrozenPolicyRestriction(
  allowedToolIds: readonly string[] | null,
): Readonly<{ allowedToolIds: readonly string[] | null }> {
  const restriction = createNullPrototypeRecord<unknown>();
  defineDataProperty(restriction, "allowedToolIds", allowedToolIds);
  return freezeObject(restriction) as Readonly<{
    allowedToolIds: readonly string[] | null;
  }>;
}

function createFrozenPolicyRoot(
  mode: "unrestricted",
): SourceIntegrationPolicyManifest;
function createFrozenPolicyRoot(
  mode: "allowlist",
  integrations: Readonly<
    Record<
      string,
      Readonly<{ allowedToolIds: readonly string[] | null }>
    >
  >,
): SourceIntegrationPolicyManifest;
function createFrozenPolicyRoot(
  mode: "unrestricted" | "allowlist",
  integrations?: Readonly<
    Record<
      string,
      Readonly<{ allowedToolIds: readonly string[] | null }>
    >
  >,
): SourceIntegrationPolicyManifest {
  const policy = createNullPrototypeRecord<unknown>();
  defineDataProperty(policy, "schemaVersion", 1);
  defineDataProperty(policy, "mode", mode);
  if (mode === "allowlist") {
    defineDataProperty(policy, "integrations", integrations);
  }
  return freezeObject(policy) as SourceIntegrationPolicyManifest;
}

function snapshotPolicyAllowedToolIds(
  rawToolIds: unknown,
  policyBudget: StringSnapshotBudget,
): string[] | null {
  let allowedToolIds: string[] | null = null;
  if (rawToolIds !== null) {
    allowedToolIds = snapshotStringArray(
      rawToolIds,
      "sourceIntegrationPolicy.allowedToolIds",
      MAX_WORKER_RECORD_ENTRIES,
      MAX_WORKER_POLICY_SEGMENT_CHARS,
      policyBudget,
    );
    const seenToolIds = new NativeSet<string>();
    for (let index = 0; index < allowedToolIds.length; index++) {
      const toolId = allowedToolIds[index]!;
      if (!matches(CANONICAL_POLICY_SEGMENT_PATTERN, toolId)) {
        return invalidWorkerRequest("sourceIntegrationPolicy.allowedToolIds");
      }
      if (apply(setHas, seenToolIds, [toolId])) {
        return invalidWorkerRequest(
          "sourceIntegrationPolicy.allowedToolIds",
        );
      }
      apply(setAdd, seenToolIds, [toolId]);
    }
    apply(arraySort, allowedToolIds, [compareStrings]);
    freezeObject(allowedToolIds);
  }
  return allowedToolIds;
}

export function snapshotSourceIntegrationPolicy(
  value: unknown,
): SourceIntegrationPolicyManifest {
  const common = requireRecordShape(
    value,
    ["schemaVersion", "mode"],
    ["integrations"],
    "sourceIntegrationPolicy",
  );
  if (
    readDataProperty(common, "schemaVersion") !== 1
  ) {
    return invalidWorkerRequest("sourceIntegrationPolicy");
  }

  const mode = readDataProperty(common, "mode");
  const integrationsField = readOptionalDataProperty(common, "integrations");
  if (mode === "unrestricted") {
    if (integrationsField.present) {
      return invalidWorkerRequest("sourceIntegrationPolicy");
    }
    return createFrozenPolicyRoot("unrestricted");
  }
  if (mode !== "allowlist" || !integrationsField.present) {
    return invalidWorkerRequest("sourceIntegrationPolicy");
  }

  const { record: rawIntegrations, keys: integrationNames } = requirePlainDataRecord(
    integrationsField.value,
    "sourceIntegrationPolicy.integrations",
  );
  apply(arraySort, integrationNames, [compareStrings]);
  const integrations: Record<
    string,
    Readonly<{ readonly allowedToolIds: readonly string[] | null }>
  > = createNullPrototypeRecord();
  const policyBudget: StringSnapshotBudget = {
    values: 0,
    utf8Bytes: 0,
    maxValues: MAX_WORKER_STRING_COLLECTION_VALUES,
    maxUtf8Bytes: MAX_WORKER_POLICY_UTF8_BYTES,
  };

  for (let integrationIndex = 0; integrationIndex < integrationNames.length; integrationIndex++) {
    const integrationName = requireString(
      integrationNames[integrationIndex],
      "sourceIntegrationPolicy.integrations",
      MAX_WORKER_POLICY_SEGMENT_CHARS,
      false,
    );
    consumeStringBudget(
      policyBudget,
      integrationName,
      "sourceIntegrationPolicy",
    );
    if (!matches(CANONICAL_POLICY_SEGMENT_PATTERN, integrationName)) {
      return invalidWorkerRequest("sourceIntegrationPolicy.integrations");
    }
    const restriction = requireRecordShape(
      readDataProperty(rawIntegrations, integrationName),
      ["allowedToolIds"],
      [],
      "sourceIntegrationPolicy.integrations",
    );
    const rawToolIds = readDataProperty(restriction, "allowedToolIds");
    const allowedToolIds = snapshotPolicyAllowedToolIds(rawToolIds, policyBudget);
    defineDataProperty(
      integrations,
      integrationName,
      createFrozenPolicyRestriction(allowedToolIds),
    );
  }

  return createFrozenPolicyRoot(
    "allowlist",
    freezeObject(integrations),
  );
}

export function snapshotRequiredSourceIntegrationPolicy(
  request: DataRecord,
): SourceIntegrationPolicyManifest {
  const field = readOptionalDataProperty(
    request,
    "sourceIntegrationPolicy",
  );
  if (!field.present) return invalidWorkerRequest("sourceIntegrationPolicy");
  return snapshotSourceIntegrationPolicy(field.value);
}

const SKILL_CATALOG_ID_MAX_CHARS = 256;
const SKILL_CATALOG_SHORT_NAME_MAX_CHARS = 64;
const SKILL_CATALOG_DESCRIPTION_MAX_CHARS = 1_024;
const SKILL_CATALOG_ALLOWED_TOOL_MAX_ENTRIES = 100;
const SKILL_CATALOG_ENTRY_MAX_STRINGS = 6 + SKILL_CATALOG_ALLOWED_TOOL_MAX_ENTRIES;

function snapshotSkillCatalogString(
  entry: DataRecord,
  key: string,
  maxChars: number,
  budget: StringSnapshotBudget,
): string {
  const value = requireString(readDataProperty(entry, key), "skills", maxChars, false);
  consumeStringBudget(budget, value, "skills");
  return value;
}

function snapshotOptionalSkillCatalogString(
  entry: DataRecord,
  key: string,
  maxChars: number,
  budget: StringSnapshotBudget,
): string | undefined {
  if (!readOptionalDataProperty(entry, key).present) return undefined;
  return snapshotSkillCatalogString(entry, key, maxChars, budget);
}

function snapshotSkillCatalogEntry(
  value: unknown,
  budget: StringSnapshotBudget,
): WorkerSkillCatalogEntry {
  const entry = requireRecordShape(
    value,
    ["id", "name", "description"],
    ["displayName", "allowedTools", "ownerAgentId", "shortName"],
    "skills",
  );
  const output: WorkerSkillCatalogEntry = {
    id: snapshotSkillCatalogString(entry, "id", SKILL_CATALOG_ID_MAX_CHARS, budget),
    name: snapshotSkillCatalogString(entry, "name", SKILL_CATALOG_ID_MAX_CHARS, budget),
    description: snapshotSkillCatalogString(
      entry,
      "description",
      SKILL_CATALOG_DESCRIPTION_MAX_CHARS,
      budget,
    ),
  };
  const displayName = snapshotOptionalSkillCatalogString(
    entry,
    "displayName",
    SKILL_CATALOG_ID_MAX_CHARS,
    budget,
  );
  if (displayName !== undefined) defineDataProperty(output, "displayName", displayName);
  const allowedTools = readOptionalDataProperty(entry, "allowedTools");
  if (allowedTools.present) {
    defineDataProperty(
      output,
      "allowedTools",
      freezeObject(snapshotStringArray(
        allowedTools.value,
        "skills",
        SKILL_CATALOG_ALLOWED_TOOL_MAX_ENTRIES,
        SKILL_CATALOG_ID_MAX_CHARS,
        budget,
      )),
    );
  }
  const ownerAgentId = snapshotOptionalSkillCatalogString(
    entry,
    "ownerAgentId",
    SKILL_CATALOG_ID_MAX_CHARS,
    budget,
  );
  const shortName = snapshotOptionalSkillCatalogString(
    entry,
    "shortName",
    SKILL_CATALOG_SHORT_NAME_MAX_CHARS,
    budget,
  );
  if (shortName !== undefined && ownerAgentId === undefined) {
    return invalidWorkerRequest("skills");
  }
  if (ownerAgentId !== undefined) defineDataProperty(output, "ownerAgentId", ownerAgentId);
  if (shortName !== undefined) defineDataProperty(output, "shortName", shortName);
  return freezeObject(output);
}

/**
 * Detach and bound the project skill catalog a request carries. Entries keep
 * the host's order, which is ascending by id with no id repeated.
 */
function snapshotWorkerSkillCatalog(request: DataRecord): WorkerSkillCatalog | undefined {
  const field = readOptionalDataProperty(request, "skills");
  if (!field.present || field.value === undefined) return undefined;
  const rawEntries = requireDenseArray(field.value, "skills", WORKER_SKILL_CATALOG_MAX_ENTRIES);
  const budget: StringSnapshotBudget = {
    values: 0,
    utf8Bytes: 0,
    maxValues: WORKER_SKILL_CATALOG_MAX_ENTRIES * SKILL_CATALOG_ENTRY_MAX_STRINGS,
    maxUtf8Bytes: WORKER_SKILL_CATALOG_MAX_UTF8_BYTES,
  };
  const catalog = new NativeArray<WorkerSkillCatalogEntry>(rawEntries.length);
  let previousId: string | undefined;
  for (let index = 0; index < rawEntries.length; index++) {
    const entry = snapshotSkillCatalogEntry(arrayElement(rawEntries, index, "skills"), budget);
    if (previousId !== undefined && compareStrings(previousId, entry.id) >= 0) {
      return invalidWorkerRequest("skills");
    }
    previousId = entry.id;
    defineDataProperty(catalog, NativeString(index), entry);
  }
  return freezeObject(catalog);
}

export function snapshotWorkerSkillCatalogField(
  request: DataRecord,
): { skills?: WorkerSkillCatalog } {
  const skills = snapshotWorkerSkillCatalog(request);
  return skills === undefined ? {} : { skills };
}
