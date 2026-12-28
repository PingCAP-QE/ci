import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1.0.11";
import {
  type Body,
  filter,
  load,
  sha,
  type Trigger,
} from "./trigger-test-utils.ts";

const triggerPath = "pingcap/ticdc/git-push-test-tools.yaml";
const triggerRoot = "tekton/v1/triggers/triggers/env-gcp/";

Deno.test("TiCDC consumer test-tools has an independent master push trigger", () => {
  const resources = load<{ resources: string[] }>(
    triggerRoot + "kustomization.yaml",
  ).resources;
  assert(resources.includes(triggerPath), "register the independent trigger");
  const trigger = load<Trigger>(triggerRoot + triggerPath);
  assertEquals(trigger.metadata?.labels?.type, "github-branch-push");
  const body: Body = {
    repository: { full_name: "pingcap/ticdc", name: "ticdc" },
    ref: "refs/heads/master",
    after: sha,
  };
  assert(filter(trigger, body));
  assertFalse(filter(trigger, { ...body, ref: "refs/heads/release-8.5" }));
  assertFalse(filter(trigger, { ...body, ref: "refs/tags/v9.0.0" }));
  assertFalse(filter(trigger, { ...body, ref: "refs/heads/feature/test" }));
  assertFalse(filter(trigger, {
    ...body,
    repository: { full_name: "pingcap-inc/ticdc" },
  }));
  assertFalse(filter(trigger, { ...body, after: "not-a-sha" }));
  assertFalse(filter(trigger, { ...body, after: "0".repeat(40) }));

  const bindings = trigger.spec.bindings ?? [];
  assert(bindings.some((b) => b.ref === "github-branch-push"));
  assert(bindings.some((b) => b.ref === "gcp-test-tools-build-params"));
  const values = Object.fromEntries(
    bindings.flatMap((b) => b.name ? [[b.name, b.value]] : []),
  );
  assertEquals(values.component, "ticdc");
  assertEquals(values.profile, "test-tools");
  assertEquals(values.os, "linux");
  assertEquals(values.arch, "amd64");
  assertEquals(trigger.spec.template.ref, "build-component-single-platform");
});

Deno.test("test tool publication uses the hub but not formal TiBuild delivery", () => {
  const dir = "tekton/v1/triggers/bindings/";
  assert(
    load<{ resources: string[] }>(dir + "kustomization.yaml").resources
      .includes("gcp-test-tools-build-params.yaml"),
  );
  const binding = load<{ spec: { params: { name: string; value: string }[] } }>(
    dir + "gcp-test-tools-build-params.yaml",
  );
  const values = Object.fromEntries(
    binding.spec.params.map((p) => [p.name, p.value]),
  );
  assertEquals(
    values.registry,
    "us-docker.pkg.dev/pingcap-testing-account/hub",
  );
  assertEquals(values["publisher-url"], "false");
  assertEquals(
    values["git-auth-broker-url"],
    "https://github-token-broker-gcp.pingcap.net",
  );
});
