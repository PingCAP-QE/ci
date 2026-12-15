import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1.0.11";
import {
  type Body,
  filter,
  load,
  overlay,
  payload,
  precedingExtensions,
  products,
  registryConfig,
  type Trigger,
} from "./trigger-test-utils.ts";

const directory = "tekton/v1/triggers/triggers/env-gcp/_/fake-github/";
const kinds = {
  "branch-push": "push",
  pr: "pull_request",
  "tag-create": "create",
};
Deno.test("ordinary build scenes come from the body across unified and legacy event types", async (t) => {
  for (const [kind, action] of Object.entries(kinds)) {
    for (
      const [suffix, platform] of [["", ""], [
        "-single-platform",
        "linux/amd64",
      ], ["-darwin", "darwin/arm64"]]
    ) {
      const route = load<Trigger>(
        `${directory}fake-github-${kind}${suffix}.yaml`,
      );
      for (
        const prefix of [
          "devbuild",
          "hotfix",
          ...(kind === "pr" ? ["gsa"] : []),
        ]
      ) {
        for (const scenario of ["dev", "hotfix"]) {
          await t.step(`${kind}${suffix}/${prefix}/${scenario}`, () => {
            const body = payload("pingcap/tidb", kind);
            body.tibuild = { scenario };
            const headers = {
              "ce-type": `net.pingcap.tibuild.${prefix}.${action}`,
              "ce-paramplatform": platform,
              "ce-paramscenario": scenario === "dev" ? "hotfix" : "dev",
              "ce-paramishotfix": String(scenario === "dev"),
            };
            assert(filter(route, body, headers));
            assertEquals(
              precedingExtensions(route, body, headers).scenario,
              scenario,
            );
            assertEquals(
              overlay(route, "registry", body, headers),
              registryConfig[`TIBUILD_REGISTRY_${scenario.toUpperCase()}`],
            );
            if (prefix === "gsa") {
              const noMetadata = payload("pingcap/tidb", kind);
              assertFalse(
                filter(route, noMetadata, headers),
                "legacy GSA types never imply a default dev scene",
              );
            }
            for (
              const invalid of [{}, { scenario: "" }, { scenario: "unknown" }, {
                scenario: "gsa",
              }, { scenario, registry: "attacker/override" }] as Body[]
            ) {
              assertFalse(
                filter(route, { ...body, tibuild: invalid }, headers),
              );
            }
          });
        }
      }
    }
  }
});

Deno.test("unified GSA PR events select only the private receiver", () => {
  const gsa = load<Trigger>(`${directory}fake-github-gsa.yaml`);
  const ordinary = load<Trigger>(
    `${directory}fake-github-pr-single-platform.yaml`,
  );
  const body = payload("pingcap/tidb-ghsa-aaaa-bbbb-cccc", "pr");
  body.tibuild = { scenario: "gsa" };
  for (const prefix of ["devbuild", "hotfix", "gsa"]) {
    const headers = {
      "ce-type": `net.pingcap.tibuild.${prefix}.pull_request`,
      "ce-paramplatform": "linux/amd64",
    };
    assert(filter(gsa, body, headers));
    assertFalse(filter(ordinary, body, headers));
    assertEquals(
      overlay(gsa, "registry", body, headers),
      registryConfig.TIBUILD_REGISTRY_GSA,
    );
    const missing = { ...body };
    delete missing.tibuild;
    assertFalse(filter(gsa, missing, headers));
  }
  for (const action of ["push", "create"]) {
    assertFalse(
      filter(gsa, body, {
        "ce-type": "net.pingcap.tibuild.devbuild." + action,
        "ce-paramplatform": "linux/amd64",
      }),
    );
  }
});

Deno.test("serverless dev-only support survives unified event types", () => {
  for (const [kind, action] of Object.entries(kinds)) {
    const route = load<Trigger>(
      `${directory}fake-github-${kind}-single-platform.yaml`,
    );
    for (const product of products) {
      const body = payload(`tidbcloud/${product}`, kind);
      const headers = {
        "ce-type": `net.pingcap.tibuild.devbuild.${action}`,
        "ce-paramplatform": "linux/amd64",
        "ce-paramproduct": product,
      };
      body.tibuild = { scenario: "dev" };
      assert(filter(route, body, headers));
      body.tibuild = { scenario: "hotfix" };
      assertFalse(filter(route, body, headers));
      body.tibuild = { scenario: "gsa" };
      assertFalse(filter(route, body, headers));
    }
  }
});
