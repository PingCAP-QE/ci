import { assertEquals } from "jsr:@std/assert@1.0.11";
import { load } from "./trigger-test-utils.ts";

const service = "http://v2-tibuild-v2.tibuild.svc";
type Param = { name: string; default?: string; value?: string };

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
