import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import * as discoveryModule from "./discovery.ts";
import * as factoryModule from "./factory.ts";
import * as scheduleModule from "./index.ts";
import * as publicScheduleModule from "./public.ts";
import * as typesModule from "./types.ts";
import * as validationModule from "./validation.ts";

const expectedRuntimeExports = [
  "discoverSchedules",
  "isScheduleDefinition",
  "legacyScheduleTargetDiagnostic",
  "schedule",
];

describe("schedule/index.ts exports", () => {
  it("preserves the runtime export surface for veryfront/schedule", () => {
    assertEquals(Object.keys(scheduleModule).sort(), expectedRuntimeExports);
    assertEquals(Object.keys(publicScheduleModule).sort(), ["isScheduleDefinition", "schedule"]);
  });

  it("keeps public exports wired to their owning modules", () => {
    assertStrictEquals(scheduleModule.schedule, factoryModule.schedule);
    assertStrictEquals(scheduleModule.discoverSchedules, discoveryModule.discoverSchedules);
    assertStrictEquals(scheduleModule.isScheduleDefinition, typesModule.isScheduleDefinition);
    assertStrictEquals(
      scheduleModule.legacyScheduleTargetDiagnostic,
      validationModule.legacyScheduleTargetDiagnostic,
    );
    assertStrictEquals(publicScheduleModule.schedule, scheduleModule.schedule);
    assertStrictEquals(
      publicScheduleModule.isScheduleDefinition,
      scheduleModule.isScheduleDefinition,
    );
  });
});
