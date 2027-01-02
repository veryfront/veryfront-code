import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { MemorySlot, MemorySlotProvider, MemorySlotScope } from "./slots.ts";

const scope = { type: "team", key: "design" } as const;

// The contract promises no order, so compare by name.
async function listByName(provider: MemorySlotProvider, from: MemorySlotScope = scope) {
  return (await provider.list(from)).sort((a, b) => a.name < b.name ? -1 : 1);
}

/** Check the behavior that every built-in `MemorySlotProvider` shares. */
export function testMemorySlotProvider(
  label: string,
  withProvider: (run: (provider: MemorySlotProvider) => Promise<void>) => Promise<void>,
  options: { ignore?: boolean } = {},
): void {
  const test = (name: string, run: (provider: MemorySlotProvider) => Promise<void>) =>
    it({ name, ignore: options.ignore ?? false }, () => withProvider(run));

  describe(`${label} slot contract`, () => {
    test("reads, replaces, lists and deletes named values", async (provider) => {
      await provider.write(scope, { name: "owner", value: "Sam" });
      await provider.write(scope, { name: "format", value: "outline" });
      await provider.write(scope, { name: "owner", value: "Kim" });
      assertEquals(await provider.read(scope, "owner"), "Kim");
      assertEquals(await listByName(provider), [
        { name: "format", value: "outline" },
        { name: "owner", value: "Kim" },
      ]);
      await provider.delete(scope, "owner");
      assertEquals(await provider.read(scope, "owner"), undefined);
      assertEquals(await provider.list(scope), [{ name: "format", value: "outline" }]);
    });

    test("treats missing slots and scopes as empty", async (provider) => {
      assertEquals(await provider.read(scope, "format"), undefined);
      assertEquals(await provider.list(scope), []);
      await provider.delete(scope, "format");
      await provider.write(scope, { name: "format", value: "outline" });
      assertEquals(await provider.read(scope, "owner"), undefined);
      await provider.delete(scope, "owner");
      assertEquals(await provider.list(scope), [{ name: "format", value: "outline" }]);
    });

    test("can reuse a scope after its last slot is deleted", async (provider) => {
      await provider.write(scope, { name: "format", value: "outline" });
      await provider.delete(scope, "format");
      assertEquals(await provider.list(scope), []);
      await provider.write(scope, { name: "format", value: "bullets" });
      assertEquals(await provider.list(scope), [{ name: "format", value: "bullets" }]);
    });

    test("keeps any name and value exactly", async (provider) => {
      const slots: MemorySlot[] = [
        "",
        " ",
        "0",
        "null",
        "__proto__",
        "constructor",
        'quote " and \\ slash',
        "line\r\nbreak",
        "nul\0byte",
        "naïve 日本 🧠",
        "\ud800",
        "\ud801",
      ].map((name) => ({ name, value: name }));
      for (const slot of slots) await provider.write(scope, slot);
      for (const { name, value } of slots) assertEquals(await provider.read(scope, name), value);
      assertEquals(
        await listByName(provider),
        slots.sort((a, b) => a.name < b.name ? -1 : 1),
      );
      for (const { name } of slots) await provider.delete(scope, name);
      assertEquals(await provider.list(scope), []);
    });

    test("keeps every scope separate", async (provider) => {
      const keys = [
        "",
        "a",
        "a:b",
        "a b",
        '","',
        'a","b',
        '"]',
        "a\\",
        "*",
        "{a}",
        "a\r\nb",
        "\ud800",
        "\ud801",
        "\ufffd",
        "user:a",
        "é",
        "e\u0301",
      ];
      const scopes = (["user", "team", "channel", "project"] as const)
        .flatMap((type) => keys.map((key) => ({ type, key })));
      for (const [index, target] of scopes.entries()) {
        assertEquals(await provider.list(target), []);
        await provider.write(target, { name: "id", value: String(index) });
      }
      for (const [index, target] of scopes.entries()) {
        assertEquals(await provider.list(target), [{ name: "id", value: String(index) }]);
      }
      await provider.delete(scopes[0]!, "id");
      assertEquals(await provider.read(scopes[1]!, "id"), "1");
    });

    test("keeps every value of concurrent writers", async (provider) => {
      const names = Array.from({ length: 200 }, (_, index) => `slot-${index}`);
      await Promise.all(names.map((name) => provider.write(scope, { name, value: name })));
      assertEquals((await provider.list(scope)).length, names.length);
      await Promise.all(
        names.map((name, index) =>
          index % 2
            ? provider.delete(scope, name)
            : provider.write(scope, { name, value: "updated" })
        ),
      );
      const remaining = await provider.list(scope);
      assertEquals(remaining.length, names.length / 2);
      assertEquals(remaining.every(({ value }) => value === "updated"), true);
    });
  });
}
