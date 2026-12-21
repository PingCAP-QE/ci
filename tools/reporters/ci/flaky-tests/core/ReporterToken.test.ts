import assert from "node:assert/strict";
import { issueToken } from "./ReporterToken.ts";

const endpoint = "https://broker.example.invalid/v1/token";

Deno.test("only issues write, one target, no redirects", async () => {
  for (const repo of ["pingcap/tidb", "tikv/pd", "example/private"]) {
    let calls = 0;
    const id = repo === "example/private" ? "492109999" : undefined;
    const token = await issueToken(
      endpoint,
      repo,
      "identity",
      id,
      (url, init) => {
        const req = new Request(url, init);
        assert.equal(req.redirect, "error");
        if (++calls === 1) {
          assert.equal(
            req.url,
            endpoint,
          );
          assert.equal(req.method, "POST");
          assert.equal(req.headers.get("Authorization"), "Bearer identity");
          assert.deepEqual(JSON.parse(String(init?.body)), {
            repo,
            permissions: { issues: "write" },
          });
          return Promise.resolve(Response.json({ token: "scoped" }));
        }
        assert.equal(req.url, "https://api.github.com/repositories/492109999");
        assert.equal(req.headers.get("Authorization"), "Bearer scoped");
        return Promise.resolve(
          Response.json({ id: Number(id), full_name: repo }),
        );
      },
    );
    assert.equal(token, "scoped");
    assert.equal(calls, id ? 2 : 1);
  }
});

Deno.test("reject missing grants, empty tokens and private repository drift", async () => {
  for (
    const response of [
      new Response(null, { status: 403 }),
      Response.json({ token: "" }),
    ]
  ) {
    await assert.rejects(
      issueToken(
        endpoint,
        "tikv/pd",
        "identity",
        undefined,
        () => Promise.resolve(response),
      ),
      /403|Missing/,
    );
  }
  for (
    const metadata of [{ id: 1, full_name: "example/private" }, {
      id: 492109999,
      full_name: "example/other",
    }]
  ) {
    await assert.rejects(
      issueToken(
        endpoint,
        "example/private",
        "identity",
        "492109999",
        (_, init) =>
          Promise.resolve(
            Response.json(
              init?.method === "POST" ? { token: "scoped" } : metadata,
            ),
          ),
      ),
      /mismatch/,
    );
  }
});

Deno.test("reject plaintext before sending the service account identity", async () => {
  await assert.rejects(
    issueToken(
      "http://broker.example.invalid/v1/token",
      "tikv/pd",
      "identity",
      undefined,
      () => {
        throw new Error("unexpected request");
      },
    ),
    /Invalid broker endpoint/,
  );
});
