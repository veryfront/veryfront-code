/** Runtime validation for the framework's advertised bounded search contract. @internal */
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-extensions.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
ensureBuiltinSchemaValidator();
const schema = defineSchema((z) =>
  z.object({
    query: z.string().max(500).optional(),
    cursor: z.string().min(1).max(13_334).optional(),
    limit: z.number().int().min(1).max(12).optional(),
    shard_count: z.number().int().min(1).max(8).optional(),
    shard_index: z.number().int().min(0).max(7).optional(),
  }).strict()
);
const validator = schema();
const parse = validator.safeParse;
const apply = Reflect.apply;
export function validateBoundedFrameworkInput(input: unknown): void {
  const parsed = apply(parse, validator, [input]) as ReturnType<typeof parse>;
  if (!parsed.success) throw new Error("Invalid bounded framework knowledge input");
  const value = parsed.data;
  if (!value.cursor && (value.shard_index ?? 0) >= (value.shard_count ?? 1)) {
    throw new Error("Invalid bounded framework knowledge shard");
  }
}
