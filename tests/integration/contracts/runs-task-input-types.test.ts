import type { components } from "../../../src/runs/contract/runs-api.generated.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

type Expect<T extends true> = T;
type HasEvent<T, K extends string> = Extract<T, { event_type: K }> extends never ? false : true;
const typedEvents: [
  Expect<HasEvent<components["schemas"]["RunEvent"], "AGENT_RUN_TASK_INPUT_ACCEPTED">>,
  Expect<HasEvent<components["schemas"]["RunEvent"], "AGENT_RUN_TASK_INPUT_ADMITTED">>,
  Expect<HasEvent<components["schemas"]["RunSnapshotEvent"], "AGENT_RUN_TASK_INPUT_ACCEPTED">>,
  Expect<HasEvent<components["schemas"]["RunSnapshotEvent"], "AGENT_RUN_TASK_INPUT_ADMITTED">>,
] = [true, true, true, true];

it("publishes both task-input events in live and snapshot Runs contracts", async () => {
  assertEquals(typedEvents, [true, true, true, true]);
  const document = JSON.parse(
    await Deno.readTextFile(
      new URL(
        "../../../src/runs/contract/openapi.target.json",
        import.meta.url,
      ),
    ),
  );
  for (const eventType of ["AGENT_RUN_TASK_INPUT_ACCEPTED", "AGENT_RUN_TASK_INPUT_ADMITTED"]) {
    assertEquals(typeof document["x-event-payloads"][eventType]?.$ref, "string");
    for (const schemaName of ["RunEvent", "RunSnapshotEvent"]) {
      const variants = document.components.schemas[schemaName].oneOf;
      assertEquals(
        variants.some((variant: { properties: { event_type: { enum?: string[] } } }) =>
          variant.properties.event_type.enum?.includes(eventType)
        ),
        true,
      );
      const fallback = variants.find((variant: { properties: { event_type: { not?: unknown } } }) =>
        variant.properties.event_type.not
      );
      assertEquals(fallback.properties.event_type.not.enum.includes(eventType), true);
    }
  }
});
