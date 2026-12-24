import { assertEquals } from "jsr:@std/assert@1.0.11";
import { load } from "./trigger-test-utils.ts";

const service = "http://v2-tibuild-v2.tibuild.svc";
type Param = { name: string; default?: string; value?: string };

Deno.test("Linux image builds report multi-arch tags from the final pushed YAML", async (test) => {
  const { spec } = load<{
    spec: {
      results: { name: string; type: string }[];
      steps: {
        name: string;
        script: string;
        env: { name: string; value: string }[];
      }[];
    };
  }>("tekton/v1/tasks/pingcap-build-images.yaml");
  assertEquals(
    spec.results.find((r) => r.name === "has-multi-arch")?.type,
    "string",
  );
  const collect = spec.steps.find((step) =>
    step.name === "collect-multi-arch"
  )!;
  const tmp = Deno.makeTempDirSync();
  try {
    // Stand in for the artifacts script that updates the result during -m.
    Deno.writeTextFileSync(
      `${tmp}/build-package-images.sh`,
      `#!/bin/sh
[ "$1 $2 $3" = "-P -m -o" ] || exit 1
printf '%s' "$FINAL_YAML" > "$4"
`,
      { mode: 0o700 },
    );
    const env = Object.fromEntries(collect.env.map(({ name, value }) => [
      name,
      value.replace("$(results.pushed.path)", `${tmp}/pushed`)
        .replace("$(results.has-multi-arch.path)", `${tmp}/has-multi-arch`),
    ]));
    const single = `images:
- repo: registry/image
  tag: latest_linux_amd64
  digest: 'sha256:abcd'
`;
    for (
      const [name, pushed, expected] of [
        ["multi-arch", single + "  multi_arch_tags:\n    - latest\n", "true"],
        [
          "mixed images",
          single + "- repo: registry/other\n  multi_arch_tags: [v1]",
          "true",
        ],
        ["single-arch", single, "false"],
        ["empty tags", single + "  multi_arch_tags: []", "false"],
        ["null tags", single + "  multi_arch_tags: null", "false"],
        ["scalar tag", single + "  multi_arch_tags: latest", "false"],
        ["blank tags", single + '  multi_arch_tags: [null, ""]', "false"],
        ["comment", single + "  # multi_arch_tags: [latest]", "false"],
        ["empty result", "", "false"],
        ["empty mapping", "{}", "false"],
        ["quoted empty mapping", '"{}"', "false"],
      ] as const
    ) {
      await test.step(name, () => {
        Deno.writeTextFileSync(`${tmp}/has-multi-arch`, "");
        const result = new Deno.Command("sh", {
          args: ["-c", collect.script.replaceAll("/workspace/", `${tmp}/`)],
          env: { ...env, FINAL_YAML: pushed },
        }).outputSync();
        assertEquals(
          result.success,
          true,
          new TextDecoder().decode(result.stderr),
        );
        assertEquals(Deno.readTextFileSync(`${tmp}/has-multi-arch`), expected);
        assertEquals(Deno.readTextFileSync(`${tmp}/pushed`), pushed);
      });
    }
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("build and GA image delivery always submit and wait through TiBuild", () => {
  for (
    const path of [
      "delivery/pingcap-deliver-images",
      "release/tag-and-deliver-rc2ga-on-oci-artifacts",
    ]
  ) {
    const { spec } = load<{
      spec: {
        params: Param[];
        steps: { ref?: { name: string }; when?: unknown; params?: Param[] }[];
      };
    }>(`tekton/v1/tasks/${path}.yaml`);
    assertEquals(
      spec.params.find((p) => p.name === "publisher-url")?.default,
      service,
    );
    const actions = spec.steps.filter((step) => step.ref);
    assertEquals(actions.map((step) => step.ref?.name), [
      "submit-publish-images",
      "wait-publish-units",
    ]);
    for (const step of actions) {
      assertEquals(step.when, undefined);
      assertEquals(
        step.params?.find((p) => p.name === "publisher-url")?.value,
        "$(params.publisher-url)",
      );
    }
  }
});

function publisher(params: Param[]) {
  return params.find((p) => p.name === "publisher-url")?.value;
}

Deno.test("build bindings select the publisher for both artifact types", () => {
  for (const profile of ["classic", "internal", "ng", "hotfix", "dev"]) {
    const { spec } = load<{ spec: { params: Param[] } }>(
      `tekton/v1/triggers/bindings/gcp-${profile}-build-params.yaml`,
    );
    assertEquals(
      publisher(spec.params),
      ["dev", "hotfix"].includes(profile) ? "" : service,
      profile,
    );
  }
  for (const event of ["branch-push", "tag-create"]) {
    const { spec } = load<{ spec: { bindings: Param[] } }>(
      `tekton/v1/triggers/triggers/env-gcp/tidbcloud/serverless/${event}.yaml`,
    );
    assertEquals(publisher(spec.bindings), service, event);
  }
});

Deno.test("Linux and GA pipelines forward the same publisher to delivery tasks", () => {
  for (
    const [pipeline, names] of [
      ["pingcap-build-package-linux", ["deliver-binaries", "deliver-images"]],
      ["pingcap-release-ga", ["ga-tag-oci-artifacts"]],
    ] as const
  ) {
    const { spec } = load<
      { spec: { tasks: { name: string; params: Param[] }[] } }
    >(
      `tekton/v1/pipelines/${pipeline}.yaml`,
    );
    for (const name of names) {
      const task = spec.tasks.find((task) => task.name === name)!;
      assertEquals(publisher(task.params), "$(params.publisher-url)", name);
    }
  }
});
