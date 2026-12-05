import { privateJsonParse } from "#veryfront/security/private-json.ts";
import {
  hasToolExecutionErrorMarker,
  readToolResultOwnDataProperty,
} from "#veryfront/tool/result.ts";
import { SKILL_DOCUMENT_MAX_CHARACTERS, SKILL_ID_MAX_LENGTH } from "./limits.ts";
import { hasControlCharacters, isWellFormedUtf16 } from "./string-safety.ts";

const arrayIsArray = Array.isArray;
const objectHasOwn = Object.hasOwn;

function isRecord(value: unknown): value is Record<string, unknown> {
  try {
    return value !== null && typeof value === "object" && !arrayIsArray(value);
  } catch {
    return false;
  }
}

function parseToolResultJson(result: string): unknown {
  try {
    return privateJsonParse(result);
  } catch {
    return null;
  }
}

/** @internal Unwrap a stored tool result into its data payload. */
export function normalizeToolResultPayload(result: unknown): unknown {
  const parsed = typeof result === "string" ? parseToolResultJson(result) : result;
  if (!isRecord(parsed)) return parsed;
  const type = readToolResultOwnDataProperty(parsed, "type");
  if (type === "json" && objectHasOwn(parsed, "value")) {
    const value = readToolResultOwnDataProperty(parsed, "value");
    return typeof value === "string" ? parseToolResultJson(value) : value;
  }
  return parsed;
}

/** @internal Normalize a validated skill activation without granting result provenance. */
export function getSkillActivationResult(result: unknown): Record<string, unknown> | undefined {
  const normalized = normalizeToolResultPayload(result);
  if (!isRecord(normalized) || hasToolExecutionErrorMarker(normalized)) return undefined;
  const skillId = readToolResultOwnDataProperty(normalized, "skillId");
  const instructions = readToolResultOwnDataProperty(normalized, "instructions");
  const isActivation = typeof skillId === "string" &&
    skillId.length > 0 &&
    skillId.length <= SKILL_ID_MAX_LENGTH &&
    isWellFormedUtf16(skillId) &&
    !hasControlCharacters(skillId) &&
    typeof instructions === "string" &&
    instructions.length <= SKILL_DOCUMENT_MAX_CHARACTERS &&
    isWellFormedUtf16(instructions);
  return isActivation ? normalized : undefined;
}

/** @internal Instructions that load_skill returns instead of the body when the body is already loaded. */
export function getAlreadyLoadedSkillInstructions(skillId: string): string {
  return `Skill "${skillId}" is already loaded in this turn.`;
}
