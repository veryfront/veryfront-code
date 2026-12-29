import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ApiClient } from "#cli/shared/config";
import { listStoredSchedules } from "./handler.ts";

describe("listStoredSchedules", () => {
  for (const sourceTriggerId of [undefined, "weekly"]) {
    it(`filters every page to main-branch schedules with maximum page size (${sourceTriggerId ?? "all"})`, async () => {
      const requests: { path: string; params?: Record<string, string> }[] = [];
      const client: ApiClient = {
        get<T>(path: string, params?: Record<string, string>): Promise<T> {
          requests.push({ path, params });
          const first = requests.length === 1;
          return Promise.resolve({
            data: [{
              id: first ? "stored-weekly" : "stored-daily",
              status: first ? "paused" : "active",
              definition_source: "source",
              source_trigger_id: first ? "weekly" : "daily",
              runtime_target_kind: "main_branch",
            }],
            page_info: { next: first ? "next-page" : null },
          } as T);
        },
        post: () => Promise.reject(new Error("Unexpected POST")),
        put: () => Promise.reject(new Error("Unexpected PUT")),
        patch: () => Promise.reject(new Error("Unexpected PATCH")),
        delete: () => Promise.reject(new Error("Unexpected DELETE")),
      };
      const stored = await listStoredSchedules(
        client,
        "/projects/example/schedules",
        sourceTriggerId,
      );
      const params = {
        runtime_target_kind: "main_branch",
        limit: "200",
        ...(sourceTriggerId ? { source_trigger_id: sourceTriggerId } : {}),
      };
      assertEquals(requests, [
        { path: "/projects/example/schedules", params },
        { path: "/projects/example/schedules", params: { ...params, cursor: "next-page" } },
      ]);
      assertEquals(
        stored,
        new Map([
          ["weekly", { id: "stored-weekly", status: "paused" }],
          ["daily", { id: "stored-daily", status: "active" }],
        ]),
      );
    });
  }
});
