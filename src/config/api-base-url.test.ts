import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deriveApiBaseUrl } from "./api-base-url.ts";

describe("deriveApiBaseUrl", () => {
  it("leaves missing and empty bases unset for the caller default", () => {
    assertEquals(deriveApiBaseUrl(undefined), undefined);
    assertEquals(deriveApiBaseUrl(""), undefined);
    assertEquals(deriveApiBaseUrl("///"), undefined);
    assertEquals(deriveApiBaseUrl(" \t\n"), undefined);
  });
  it("trims whitespace before deriving the trailing segment", () => {
    assertEquals(
      deriveApiBaseUrl(" \thttps://graphql.example/graphql/// \n"),
      "https://graphql.example/api",
    );
    assertEquals(
      deriveApiBaseUrl(" https://api.example/graphql-proxy/v1 "),
      "https://api.example/graphql-proxy/v1",
    );
  });
  it("derives https://graphql.example/graphql", () => {
    assertEquals(
      deriveApiBaseUrl("https://graphql.example/graphql"),
      "https://graphql.example/api",
    );
  });
  it("derives https://graphql.example/graphql///", () => {
    assertEquals(
      deriveApiBaseUrl("https://graphql.example/graphql///"),
      "https://graphql.example/api",
    );
  });
  it("derives https://api.example/graphql-proxy/v1", () => {
    assertEquals(
      deriveApiBaseUrl("https://api.example/graphql-proxy/v1"),
      "https://api.example/graphql-proxy/v1",
    );
  });
  it("derives https://api.example/graphql/v1/", () => {
    assertEquals(
      deriveApiBaseUrl("https://api.example/graphql/v1/"),
      "https://api.example/graphql/v1",
    );
  });
  it("derives https://graphql.example", () => {
    assertEquals(deriveApiBaseUrl("https://graphql.example"), "https://graphql.example");
  });
  it("derives https://api.example/api///", () => {
    assertEquals(deriveApiBaseUrl("https://api.example/api///"), "https://api.example/api");
  });
});
