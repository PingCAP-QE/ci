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
Deno.test("GSA simulated PR events reuse the Linux build with a CI-owned destination", () => {
  const trigger = load<Trigger>(path);
  for (const kind of ["pr"]) {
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
    const refspec = overlay(
      trigger,
      "source",
      body,
      header,
      "refspec",
    ) as string;
    assert(refspec.includes("0123456789abcdef0123456789abcdef01234567"));
    assert(!refspec.includes("refs/pull/"));
    if (kind === "pr") {
      assertEquals(overlay(trigger, "source", body, header, "ref"), "main");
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
      "github-bot",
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

Deno.test("GSA passes a validated signed version override to the Linux Pipeline", () => {
  const trigger = load<Trigger>(path);
  const header = {
    "ce-type": "net.pingcap.tibuild.gsa.pull_request",
    "ce-paramplatform": "linux/amd64",
  };
  const body = payload("pingcap/tidb-ghsa-aaaa-bbbb-cccc", "pr");
  body.tibuild = { scenario: "gsa", version: "v8.5.6-20261216-b0ff608" };

  assert(filter(trigger, body, header));
  assertEquals(
    overlay(trigger, "custom-params", body, header, "version-override"),
    "v8.5.6-20261216-b0ff608",
  );

  for (
    const version of [
      "8.5.6-20261216-b0ff608",
      "v8.5.6-",
      "v8.5.6-" + "a".repeat(58),
    ]
  ) {
    assertFalse(
      filter(trigger, {
        ...body,
        tibuild: { scenario: "gsa", version },
      }, header),
      version,
    );
  }

  const template = (trigger.spec.template as any).spec;
  assert(
    template.params.some((param: any) =>
      param.name === "version-override"
    ),
  );
  const run = template.resourcetemplates[0];
  assertEquals(
    run.spec.params.find((param: any) =>
      param.name === "version-override"
    ).value,
    "$(tt.params.version-override)",
  );
});

Deno.test("GSA simulated events reject unrelated repositories, forged routing and mutable revisions", () => {
  const trigger = load<Trigger>(path);
  const header = {
    "ce-type": "net.pingcap.tibuild.gsa.pull_request",
    "ce-paramplatform": "linux/amd64",
  };
  const valid = () => ({
    ...payload("pingcap/tidb-ghsa-aaaa-bbbb-cccc", "pr"),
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
      ...payload(repo, "pr"),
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
  assertFalse(
    filter(trigger, {
      ...valid(),
      pull_request: {
        number: 42n,
        head: { sha: "main" },
        base: { ref: "main" },
      },
    }, header),
  );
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

Deno.test("GSA reuses hotfix repository, resource and profile mapping across products and Linux architectures", () => {
  const trigger = load<Trigger>(path);
  const hotfix = load<Trigger>(
    "tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-pr-single-platform.yaml",
  );
  for (
    const repo of [
      "pingcap/tidb",
      "tikv/pd",
      "tikv/tikv",
      "pingcap/tiflash",
      "pingcap/tiflow",
      "pingcap/tiproxy",
      "pingcap/ticse",
      "tidbcloud/cloud-storage-engine",
    ]
  ) {
    for (const platform of ["linux/amd64", "linux/arm64"]) {
      const body = payload(repo + "-ghsa-aaaa-bbbb-cccc", "pr");
      body.tibuild = { scenario: "gsa" };
      const headers = {
        "ce-type": "net.pingcap.tibuild.gsa.pull_request",
        "ce-paramplatform": platform,
        "ce-paramprofile": "enterprise",
        "ce-parambuilderimage": "builder.example.com/team/image:pinned",
        "ce-paramplugingitref": "branch/release-8.5",
      };
      assert(filter(trigger, body, headers), repo + platform);
      const builder = () =>
        overlay(trigger, "custom-params", body, headers, "builder-image");
      assertEquals(builder(), "");
      const builderImage = "ghcr.io/pingcap-qe/cd/builders/tidb:v1";
      body.tibuild = { scenario: "gsa", builderImage };
      assertEquals(builder(), builderImage);
      const ordinary = payload(repo, "pr");
      ordinary.tibuild = { scenario: "hotfix", builderImage };
      const oldHeaders = {
        ...headers,
        "ce-type": "net.pingcap.tibuild.hotfix.pull_request",
      };
      assertEquals(
        overlay(trigger, "component", body, headers),
        overlay(hotfix, "component", ordinary, oldHeaders),
      );
      assertEquals(
        overlay(trigger, "resource-config", body, headers),
        overlay(hotfix, "resource-config", ordinary, oldHeaders),
      );
      for (
        const key of [
          "profile",
          "builder-image",
          "external-git-ref",
          "fetch-external",
          "os",
          "arch",
        ]
      ) {
        assertEquals(
          overlay(trigger, "custom-params", body, headers, key),
          overlay(hotfix, "custom-params", ordinary, oldHeaders, key),
          repo + key,
        );
      }
    }
  }
});
Deno.test("GSA accepts only pull-request events", () => {
  const trigger = load<Trigger>(path);
  for (
    const [type, kind] of [["push", "branch-push"], ["create", "tag-create"]]
  ) {
    const body = payload("tikv/pd-ghsa-aaaa-bbbb-cccc", kind);
    body.tibuild = { scenario: "gsa" };
    assertFalse(
      filter(trigger, body, {
        "ce-type": "net.pingcap.tibuild.gsa." + type,
        "ce-paramplatform": "linux/arm64",
      }),
    );
  }
});
