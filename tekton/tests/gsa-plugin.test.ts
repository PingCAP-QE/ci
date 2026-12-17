import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import {
  evaluate,
  filter,
  load,
  overlay,
  payload,
  type Trigger,
} from "./trigger-test-utils.ts";

const task = load<{
  spec: {
    steps: {
      name: string;
      when: ({ input: string; operator: string; values: string[] } | {
        cel: string;
      })[];
      script: string;
      env: { name: string; value: string }[];
    }[];
  };
}>("tekton/v1/tasks/pingcap-git-clone.yaml");
const repo = "pingcap/tidb-ghsa-aaaa-bbbb-cccc";
const url = "https://github.com/" + repo + ".git";
type Params = { name: string; value: string }[];
type InlineTrigger = Trigger & {
  spec: {
    template: { spec: { resourcetemplates: { spec: { params: Params } }[] } };
  };
};
const trigger = load<InlineTrigger>(
  "tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-gsa.yaml",
);

Deno.test("All plugin steps accept TiDB Enterprise forks and retain the source boundary", () => {
  const steps = task.spec.steps.filter((s) => s.name.endsWith("-external"));
  assertEquals(steps.map((s) => s.name), [
    "init-external",
    "resolve-external",
    "clone-external",
  ]);
  for (
    const [source, enabled, want] of [
      [url, "true", true],
      [url, "false", false],
      ["https://github.com/pingcap/tidb", "true", true],
      ["https://github.com/pingcap/tidb.git", "true", true],
      ["git@github.com:pingcap/tidb.git", "true", true],
      ["ssh://git@github.com/pingcap/tidb.git", "true", true],
      [url.replace("pingcap/", "other/"), "true", false],
      [url.replace("tidb-", "tiflash-"), "true", false],
      [url.replace("cccc", "ccc"), "true", false],
      [url + ".evil", "true", false],
    ] as const
  ) {
    const expand = (v: string) =>
      v.replaceAll("$(params.url)", source).replaceAll(
        "$(params.fetch-external)",
        enabled,
      );
    for (const step of steps) {
      assertEquals(
        step.when.every((w) =>
          "cel" in w
            ? evaluate(expand(w.cel), {}) === true
            : w.operator === "in" && w.values.includes(expand(w.input))
        ),
        want,
        step.name + " " + source,
      );
    }
  }
});

Deno.test("GSA TiDB Enterprise keeps the PR identity separate from plugin resolution", () => {
  const body = payload(repo, "pr");
  body.tibuild = { scenario: "gsa" };
  for (const arch of ["amd64", "arm64"]) {
    const header = {
      "ce-type": "net.pingcap.tibuild.devbuild.pull_request",
      "ce-paramplatform": "linux/" + arch,
      "ce-paramprofile": "enterprise",
    };
    assert(filter(trigger, body, header));
    assertEquals(overlay(trigger, "source", body, header, "ref"), "pull/42");
    assertEquals(
      overlay(trigger, "custom-params", body, header, "fetch-external"),
      "true",
    );
    assertEquals(
      overlay(trigger, "custom-params", body, {
        ...header,
        "ce-paramprofile": "community",
      }, "fetch-external"),
      "false",
    );
  }
  const pipeline = load<
    {
      spec: {
        tasks: { name: string; params: Params }[];
      };
    }
  >("tekton/v1/pipelines/pingcap-build-package-linux.yaml");
  const checkout = pipeline.spec.tasks.find((t) => t.name === "checkout")!;
  assertEquals(
    trigger.spec.bindings?.find((p) => p.name === "git-pr-base")?.value,
    "$(body.pull_request.base.ref)",
  );
  const run = trigger.spec.template.spec.resourcetemplates[0];
  assertEquals(
    run.spec.params.find((p) => p.name === "git-pr-base")?.value,
    "$(tt.params.git-pr-base)",
  );
  assertEquals(
    checkout.params.find((p) => p.name === "git-pr-base")?.value,
    "$(params.git-pr-base)",
  );
});

Deno.test("Plugin resolver uses the explicit ref, PR base or pinned hotfix on rerun", () => {
  const step = task.spec.steps.find((s) => s.name === "resolve-external")!;
  const dir = Deno.makeTempDirSync();
  try {
    const script = step.script.replaceAll("/workspace/", dir + "/");
    const base = "release-8.5-20260101-v8.5.6";
    for (
      const [prBase, override, tag, want, source = url, ref = "pull/42"] of [
        [base, "", "v8.5.6-20260102-abcdef0-1-g1234567", "release-8.5.6"],
        [base, "custom", "v8.5.6", "custom"],
        ["release-8.5", "", "v8.5.6", "release-8.5"],
        ["master", "", "v9.0.0", "master"],
        ["", "", "v8.5.6-20260102-abcdef0-1-g1234567", "release-8.5.6"],
        ["", "", "1234567", ""],
        [
          "",
          "",
          "v8.5.6",
          "release-8.5.6",
          "https://github.com/pingcap/tidb.git",
          base,
        ],
        [
          "",
          "",
          "v8.5.6",
          "release-8.5",
          "https://github.com/pingcap/tidb.git",
          "release-8.5",
        ],
      ]
    ) {
      const params: Record<string, string> = {
        "git-ref": ref,
        "url": source,
        "git-pr-base": prBase,
        "external-git-ref": override,
        "external-git-url":
          "https://github.com/pingcap-inc/enterprise-plugin.git",
      };
      const env = Object.fromEntries(
        step.env.map(
          (e) => [
            e.name,
            e.value.replace(
              /\$\(params\.([\w-]+)\)/g,
              (_, key) => params[key] ?? "",
            ),
          ],
        ),
      );
      const result = new Deno.Command("sh", {
        cwd: dir,
        args: [
          "-c",
          'git() { if [ "$1" = describe ]; then echo "$TAG"; fi; }\n' + script,
        ],
        env: { ...env, TAG: tag },
      }).outputSync();
      assertEquals(
        result.success,
        !!want,
        new TextDecoder().decode(result.stderr),
      );
      if (want) {
        assertEquals(
          Deno.readTextFileSync(dir + "/pingcap-external-revision"),
          want,
        );
      }
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
