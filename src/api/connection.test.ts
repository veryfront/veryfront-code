import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type ApiConnection, readApiConnection } from "./connection.ts";

describe("readApiConnection", () => {
  it("accepts the credential as a string or as a function read for each request", () => {
    const fixed = readApiConnection({ apiUrl: "https://api.example.test", authToken: "one" });
    assertEquals([fixed.baseUrl, fixed.getToken()], ["https://api.example.test", "one"]);

    let current = "one";
    const renewed = readApiConnection({
      apiUrl: "https://api.example.test",
      authToken: () => current,
    });
    assertEquals(renewed.getToken(), "one");
    current = "two";
    assertEquals(renewed.getToken(), "two");
  });

  it("still reads the names used before 0.1.1296", () => {
    const connection = readApiConnection(
      {
        baseUrl: "https://api.example.test",
        getToken: () => "earlier",
      } as unknown as ApiConnection,
    );
    assertEquals([connection.baseUrl, connection.getToken()], [
      "https://api.example.test",
      "earlier",
    ]);
  });
});
