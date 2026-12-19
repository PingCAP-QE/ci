import { assertEquals } from "jsr:@std/assert@1.0.11";
import { load } from "./trigger-test-utils.ts";

const service = "http://v2-tibuild-v2.tibuild.svc";
type Param = { name: string; default?: string; value?: string };

Deno.test("build and GA image delivery always submit and wait through TiBuild", () => {
  for (
    const [path, url] of [
      ["delivery/pingcap-deliver-images", "publisher-url"],
      ["release/tag-and-deliver-rc2ga-on-oci-artifacts", "image-publisher-url"],
    ]
  ) {
    const { spec } = load<{
      spec: {
        params: Param[];
        steps: { ref?: { name: string }; when?: unknown; params?: Param[] }[];
      };
    }>(`tekton/v1/tasks/${path}.yaml`);
    assertEquals(spec.params.find((p) => p.name === url)?.default, service);
    const actions = spec.steps.filter((step) => step.ref);
    assertEquals(actions.map((step) => step.ref?.name), [
      "submit-publish-images",
      "wait-publish-units",
    ]);
    for (const step of actions) {
      assertEquals(step.when, undefined);
      assertEquals(
        step.params?.find((p) => p.name === "publisher-url")?.value,
        `$(params.${url})`,
      );
    }
  }
});

Deno.test("Linux templates forward the image publisher including empty hotfix overrides", () => {
  const key = "image-publisher-url";
  const hotfix = load<{ spec: { params: Param[] } }>(
    "tekton/v1/triggers/bindings/gcp-hotfix-build-params.yaml",
  );
  assertEquals(hotfix.spec.params.find((p) => p.name === key)?.value, "");
  for (
    const path of [
      "_/build-component-linux",
      "_/build-component-single-platform",
      "_/build-component-all-platforms-mac",
      "_/build-serverless-linux",
      "pingcap/ctl/build-component-single-platform",
    ]
  ) {
    const { spec } = load<{
      spec: {
        params: Param[];
        resourcetemplates: {
          spec: { pipelineRef: { name: string }; params: Param[] };
        }[];
      };
    }>(`tekton/v1/triggers/templates/${path}.yaml`);
    assertEquals(
      spec.params.find((p) => p.name === key)?.default,
      service,
      path,
    );
    for (const run of spec.resourcetemplates) {
      const url = run.spec.params.find((p) => p.name === key);
      assertEquals(
        url?.value,
        run.spec.pipelineRef.name.includes("darwin")
          ? undefined
          : "$(tt.params.image-publisher-url)",
        path,
      );
    }
  }
});
