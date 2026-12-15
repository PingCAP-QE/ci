import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1.0.11";
import {
  filter,
  load,
  overlay,
  payload,
  registryConfig,
  type Trigger,
} from "./trigger-test-utils.ts";

const path =
  "tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-gsa.yaml";
Deno.test("GSA simulated PR and branch events reuse the Linux build with a CI-owned destination", () => {
  const trigger = load<Trigger>(path);
  for (const kind of ["pr", "branch-push"]) {
    const body = payload("pingcap/tidb-ghsa-aaaa-bbbb-cccc", kind);
    body.tibuild = { scenario: "gsa" };
    const header = {
      "ce-type": `net.pingcap.tibuild.gsa.${
        kind === "pr" ? "pull_request" : "push"
      }`,
      "ce-paramplatform": "linux/amd64",
    };
    assert(filter(trigger, body, header));
    assertEquals(overlay(trigger, "component", body, header), "tidb");
    assertEquals(
      overlay(trigger, "registry", body, header),
      registryConfig.TIBUILD_REGISTRY_GSA,
    );
    assertEquals(
      overlay(trigger, "source", body, header, "revision"),
      "0123456789abcdef0123456789abcdef01234567",
    );
    const refspec = overlay(trigger, "source", body, header, "refspec") as string;
    assert(refspec.includes("0123456789abcdef0123456789abcdef01234567"));
    assert(!refspec.includes("refs/pull/"));
    if (kind === "pr") {
      assertEquals(overlay(trigger, "source", body, header, "ref"), "pull/42");
    }
    const custom = load<Trigger>(path, {
      ...registryConfig,
      TIBUILD_REGISTRY_GSA: "europe-docker.pkg.dev/build-project/private",
    });
    assertEquals(
      overlay(custom, "registry", body, header),
      "europe-docker.pkg.dev/build-project/private",
    );
    assertFalse(
      filter(
        load<Trigger>(path, { ...registryConfig, TIBUILD_REGISTRY_GSA: "" }),
        body,
        header,
      ),
    );
    const template = (trigger.spec.template as any).spec;
    const run = template.resourcetemplates[0];
    assertEquals(run.spec.pipelineRef.name, "pingcap-build-package-linux");
    assertEquals(
      run.spec.taskRunSpecs.find((t: any) => t.pipelineTaskName === "checkout")
        .serviceAccountName,
      "gsa-checkout",
    );
    assertEquals(run.spec.workspaces.map((w: any) => w.name), ["source"]);
    const params = run.spec.params.map((p: any) => p.name);
    for (
      const name of [
        "scenario",
        "gsa-request-id",
        "expected-tree",
        "build-request-expires",
      ]
    ) assert(!params.includes(name));
    assertEquals(
      run.spec.params.find((p: any) => p.name === "publisher-url").value,
      "",
    );
  }
});
Deno.test("GSA simulated events reject unrelated repositories, forged routing and mutable revisions", () => {
  const trigger = load<Trigger>(path);
  const header = {
    "ce-type": "net.pingcap.tibuild.gsa.push",
    "ce-paramplatform": "linux/amd64",
  };
  const valid = () => ({
    ...payload("pingcap/tidb-ghsa-aaaa-bbbb-cccc", "branch-push"),
    tibuild: { scenario: "gsa" },
  });
  for (
    const repo of [
      "pingcap/tidb",
      "attacker/tidb-ghsa-aaaa-bbbb-cccc",
      "pingcap/tidb-ghsa-aaaa-bbbb-cccc-evil",
    ]
  ) {
    const body = {
      ...payload(repo, "branch-push"),
      tibuild: { scenario: "gsa" },
    };
    assertFalse(filter(trigger, body, header), repo);
  }
  assertFalse(
    filter(trigger, { ...valid(), tibuild: { scenario: "dev" } }, header),
  );
  assertFalse(
    filter(trigger, {
      ...valid(),
      tibuild: { scenario: "gsa", registry: "attacker/override" },
    }, header),
  );
  assertFalse(filter(trigger, { ...valid(), after: "main" }, header));
  assertFalse(
    filter(trigger, valid(), {
      ...header,
      "ce-type": "net.pingcap.tibuild.devbuild.push",
    }),
  );
  assertFalse(
    filter(trigger, valid(), { ...header, "ce-paramplatform": "darwin/arm64" }),
  );
});
