import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1.0.11";
import {
  type Body,
  filter,
  load,
  overlay,
  payload,
  sha,
  type Trigger,
} from "./trigger-test-utils.ts";

const dir = "tekton/v1/triggers/triggers/env-gcp/_/fake-github/";
const tags = "+refs/tags/*:refs/tags/*";
const target = "release-8.5";
const cases = [
  ["pingcap/tidb", "dev"],
  ["pingcap/tidb", "hotfix"],
  ["tidbcloud/tidb-cse", "dev"],
  ["pingcap/tidb-ghsa-aaaa-bbbb-cccc", "gsa"],
];

function event(repo: string, scenario: string, kind: string) {
  const route = scenario === "gsa" ? "gsa" : kind + "-single-platform";
  const trigger = load<Trigger>(dir + "fake-github-" + route + ".yaml");
  const body = payload(repo, kind);
  body.tibuild = { scenario };
  const action = kind === "pr"
    ? "pull_request"
    : kind === "branch-push"
    ? "push"
    : "create";
  const headers = {
    "ce-type": "net.pingcap.tibuild.devbuild." + action,
    "ce-paramplatform": "linux/arm64",
    "ce-paramgitrevision": kind === "tag-create" ? sha : "f".repeat(40),
  };
  const read = (field: string) =>
    overlay(trigger, "source", body, headers, field) as string;
  return { trigger, body, headers, read };
}

Deno.test("tibuild PRs take the base and pinned revision from the body across products", () => {
  for (const [repo, scenario] of cases) {
    const { trigger, body, headers, read } = event(repo, scenario, "pr");
    for (const base of [target, "", undefined]) {
      const pr: Body = { number: 42n, head: { sha } };
      if (base !== undefined) pr.base = { ref: base };
      body.pull_request = pr;
      assert(filter(trigger, body, headers));
      assertEquals(read("ref"), base || "pull/42");
      assertEquals(read("revision"), sha);
      assertEquals(read("refspec"), "+" + sha + ":pull/42");
    }
    body.pull_request = { number: 42n, head: { sha: "branch" } };
    assertFalse(filter(trigger, body, headers));
  }
});

Deno.test("tibuild distinguishes branch and commit pushes by signed ref", () => {
  for (const [repo, scenario] of cases.slice(0, 3)) {
    const { trigger, body, headers, read } = event(
      repo,
      scenario,
      "branch-push",
    );
    assert(filter(trigger, body, headers));
    assertEquals(read("revision"), sha);
    assertEquals(read("ref"), "feature/test");
    assertEquals(read("refspec"), "+" + sha + ":refs/heads/feature/test");
    body.ref = sha;
    assert(filter(trigger, body, headers));
    assertEquals(read("ref"), sha);
    assertEquals(read("refspec"), sha + " " + tags);
    body.after = "e".repeat(40);
    assertFalse(filter(trigger, body, headers));
  }
});

Deno.test("tibuild tag requests accept a full pin or a legacy signed tag name", () => {
  for (const [repo, scenario] of cases.slice(0, 3)) {
    const { trigger, body, headers, read } = event(
      repo,
      scenario,
      "tag-create",
    );
    assert(filter(trigger, body, headers));
    assertEquals(read("ref"), body.ref);
    assertEquals(read("revision"), sha);
    assertEquals(
      read("refspec"),
      "+refs/tags/" + body.ref + ":refs/tags/" + body.ref,
    );
    headers["ce-paramgitrevision"] = "bad pin";
    assertFalse(filter(trigger, body, headers));
    headers["ce-paramgitrevision"] = "";
    assert(filter(trigger, body, headers));
    assertEquals(read("revision"), body.ref);
    assertEquals(
      read("refspec"),
      "+refs/tags/" + body.ref + ":refs/tags/" + body.ref,
    );
  }
});

type Task = { spec: { steps: { name: string; script: string }[] } };

Deno.test("checkout selects the signed tag and rejects a mismatched commit", () => {
  const task = load<Task>("tekton/v1/tasks/pingcap-git-clone.yaml");
  const script = task.spec.steps.find((s) => s.name === "clone")!.script;
  const checkout = script.slice(
    script.indexOf("checkout_revision="),
    script.indexOf("RESULT_COMMITTER_DATE="),
  ).replace("/ko-app/git-init", "git_init");
  const { body, headers, read } = event("pingcap/tidb", "dev", "tag-create");
  for (const pin of [sha, "e".repeat(40), ""]) {
    headers["ce-paramgitrevision"] = pin;
    const result = new Deno.Command("sh", {
      args: [
        "-ec",
        `
        git_init() {
          test "$2" = "-revision=$EXPECTED_REVISION" || exit 2
        }
        git() { printf '%s' "$TAG_COMMIT"; }
        ${checkout}
      `,
      ],
      env: {
        CHECKOUT_DIR: ".",
        PARAM_GIT_REF: read("ref"),
        PARAM_REFSPEC: read("refspec"),
        PARAM_REVISION: read("revision"),
        EXPECTED_REVISION: pin ? "refs/tags/" + body.ref : String(body.ref),
        TAG_COMMIT: sha,
      },
    }).outputSync();
    assertEquals(result.code, pin && pin !== sha ? 1 : 0);
    if (!result.success) {
      assert(
        new TextDecoder().decode(result.stderr).includes("does not match"),
      );
    }
  }
});
