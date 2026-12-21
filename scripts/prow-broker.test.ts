import assert from "node:assert/strict";
import { issue, writer } from "./prow-broker.ts";

Deno.test("issue restricts the request and rejects malformed or denied responses", async () => {
  const run = (status: number, body: object) =>
    issue(
      "org/repo",
      writer,
      () => Promise.resolve("identity\n"),
      (url, init) => {
        assert.equal(
          url,
          "https://github-token-broker-gcp.pingcap.net/v1/token",
        );
        assert.equal(init?.redirect, "error");
        assert.equal(
          new Headers(init?.headers).get("Authorization"),
          "Bearer identity",
        );
        assert.deepEqual(JSON.parse(String(init?.body)), {
          repo: "org/repo",
          permissions: writer,
        });
        return Promise.resolve(Response.json(body, { status }));
      },
    );
  const valid = { token: "test-token", expires_at: "2027-01-01T00:00:00Z" };
  assert.equal(await run(200, valid), valid.token);
  await assert.rejects(run(403, valid), /403/);
  await assert.rejects(run(200, { token: "x" }), /invalid/);
  await assert.rejects(
    run(200, { ...valid, token: "test\nunsafe" }),
    /invalid/,
  );
  await assert.rejects(issue("../bad/repo", writer), /Invalid repository/);
});
