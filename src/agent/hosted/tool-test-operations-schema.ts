import { defineSchema } from "#veryfront/schemas/index.ts";

export const MAX_TOOL_TEST_OPERATIONS = 1024;

export const toolTestOperationsSchema = defineSchema((v) =>
  v.array(v.string().max(128).regex(/^[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+$/)).max(
    MAX_TOOL_TEST_OPERATIONS,
  )
);
