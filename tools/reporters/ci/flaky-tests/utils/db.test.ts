import { assertEquals, assertThrows } from "jsr:@std/assert@^1.0.19";
import { convertDsnToClientConfig } from "./db.ts";

Deno.test("convertDsnToClientConfig parses the DSN fields", () => {
  const cfg = convertDsnToClientConfig(
    "mysql://user:p%40ss@db.example:3306/flaky",
  );
  assertEquals(cfg.host, "db.example");
  assertEquals(cfg.port, 3306);
  assertEquals(cfg.user, "user");
  assertEquals(cfg.password, "p@ss");
  assertEquals(cfg.database, "flaky");
});

Deno.test("the DSN verifies the certificate and hostname by default", () => {
  for (
    const query of [
      "",
      "?ssl=",
      "?ssl=true",
      "?ssl=verify",
      "?ssl-mode=VERIFY-FULL",
      "?ssl=unknown",
    ]
  ) {
    const cfg = convertDsnToClientConfig(
      `mysql://user:pass@db.example:3306/flaky${query}`,
    );
    assertEquals(
      cfg.ssl,
      { rejectUnauthorized: true, verifyIdentity: true },
      query,
    );
  }
});

Deno.test("the DSN only disables TLS on explicit opt-out", () => {
  for (const query of ["?ssl=false", "?ssl-mode=DISABLED"]) {
    const cfg = convertDsnToClientConfig(
      `mysql://user:pass@db.example:3306/flaky${query}`,
    );
    assertEquals(cfg.ssl, undefined, query);
  }
});

Deno.test("convertDsnToClientConfig rejects a non-mysql DSN", () => {
  assertThrows(
    () => convertDsnToClientConfig("postgres://user:pass@db.example:5432/x"),
    Error,
    "Invalid DSN protocol",
  );
});

Deno.test("convertDsnToClientConfig rejects an incomplete DSN", () => {
  assertThrows(
    () => convertDsnToClientConfig("mysql://db.example/flaky"),
    Error,
    "Incomplete DSN",
  );
});
