import assert from "node:assert/strict";
import { prepare } from "./prow-broker-files.ts";
import { issue } from "./prow-broker.ts";

Deno.test("one scoped file per installation, no default credentials", async () => {
  const groups = { pingcap: ["docs", "docs-cn"], tikv: ["pd"] };
  const files: Record<string, string> = {};
  await prepare(
    groups,
    (repo, permissions, _, __, names) =>
      issue(
        repo,
        permissions,
        () => Promise.resolve("identity"),
        (_url, init) => {
          const owner = repo.split("/")[0] as keyof typeof groups;
          assert.deepEqual(JSON.parse(String(init?.body)), {
            repo: owner + "/" + groups[owner][0],
            permissions: { issues: "write" },
            repositories: groups[owner],
          });
          return Promise.resolve(
            Response.json({ token: owner, expires_at: "2027-01-01T00:00:00Z" }),
          );
        },
        names,
      ),
    (path, value) => {
      files[path] = value;
      return Promise.resolve();
    },
  );
  assert.deepEqual(files, {
    "/tokens/pingcap": "pingcap",
    "/tokens/tikv": "tikv",
  });
  await assert.rejects(prepare({}), /Missing/);
  await assert.rejects(prepare({ "../bad": ["pd"] }), /Invalid/);
  await assert.rejects(prepare({ tikv: ["org/repo"] }), /Invalid/);
  await assert.rejects(
    prepare(groups, () => Promise.reject(new Error("denied"))),
    /denied/,
  );
});
