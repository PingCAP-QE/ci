import { assertEquals } from "jsr:@std/assert@1.0.11";
import { evaluate, load } from "./trigger-test-utils.ts";

const service = "http://v2-tibuild-v2.tibuild.svc";
type Param = { name: string; default?: string; value?: string };

Deno.test("Linux image delivery requires a publisher and multi-arch tags", async (test) => {
  const { spec } = load<{
    spec: {
      tasks: {
        name: string;
        when: (
          | { input: string; operator: string; values: string[] }
          | { cel: string }
        )[];
      }[];
    };
  }>("tekton/v1/pipelines/pingcap-build-package-linux.yaml");
  const delivery = spec.tasks.find((task) => task.name === "deliver-images")!;
  const multiArch = "images:\n  multi_arch_tags:\n    - registry/image:latest";
  for (
    const [name, publisher, pushed, expected] of [
      ["multi-arch tags", service, multiArch, true],
      ["empty result", service, "", false],
      ["empty mapping", service, "{}", false],
      ["quoted empty mapping", service, '"{}"', false],
      ["single-arch tags", service, "tags:\n  - registry/image:amd64", false],
      ["missing colon", service, "multi_arch_tags", false],
      ["empty publisher", "", multiArch, false],
      ["disabled publisher", "false", multiArch, false],
    ] as const
  ) {
    await test.step(name, () => {
      const matches = delivery.when.every((condition) => {
        if ("cel" in condition) {
          return evaluate(
            condition.cel.replace(
              "'$(tasks.build-images.results.pushed)'",
              "body.pushed",
            ),
            { pushed },
          ) === true;
        }
        assertEquals(condition.input, "$(params.publisher-url)");
        assertEquals(condition.operator, "notin");
        return !condition.values.includes(publisher);
      });
      assertEquals(matches, expected);
    });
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
