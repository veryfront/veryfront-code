/** Turns a workflow definition into one whose project code answers from somewhere else. */
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import { isCallableContractSchema } from "#veryfront/schemas/schema-input.ts";
import {
  isOptionalSchema,
  schemaToInputJsonSchema,
  schemaToJsonSchema,
} from "#veryfront/schemas/json-schema.ts";
import type { WorkflowDefinition } from "../types.ts";
import {
  createRemoteProjectFunction,
  createRemoteProjectSchema,
  type InvokeProjectFunction,
} from "./project-callback.ts";

// Captured so an answer still arrives while a test holds the clock.
const realSetTimeout = globalThis.setTimeout;

/** Answer in a later task, as another process does. */
// deno-lint-ignore ban-types -- any project function
function answerLater(fn: Function, receiver: unknown): InvokeProjectFunction {
  return async (args) => {
    await new Promise((resolve) => realSetTimeout(resolve, 0));
    try {
      return { ok: true, value: toRemote(await Reflect.apply(fn, receiver, args)) };
    } catch (error) {
      return { ok: false, error };
    }
  };
}

function remoteSchema(schema: Schema<unknown>): Schema<unknown> {
  return createRemoteProjectSchema({
    document: schemaToJsonSchema(schema) ?? {},
    inputDocument: schemaToInputJsonSchema(schema),
    optional: isOptionalSchema(schema),
    safeParse: answerLater(schema.safeParse, schema),
  });
}

/** Copy plain data and replace every function and schema in it with a remote one. */
function toRemote(value: unknown, receiver?: unknown): unknown {
  if (typeof value === "function") {
    return createRemoteProjectFunction(answerLater(value, receiver));
  }
  if (typeof value !== "object" || value === null) return value;
  if (isCallableContractSchema(value)) return remoteSchema(value);
  if (Array.isArray(value)) return value.map((item) => toRemote(item));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const copy: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(value)) copy[key] = toRemote(Reflect.get(value, key), value);
  return copy;
}

export function remoteDefinition(definition: WorkflowDefinition): WorkflowDefinition {
  return toRemote(definition) as WorkflowDefinition;
}
