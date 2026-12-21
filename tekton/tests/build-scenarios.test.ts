import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1.0.11";
import {
  type Body,
  filter,
  load,
  overlay,
  payload,
  registryConfig,
  type Trigger,
} from "./trigger-test-utils.ts";

Deno.test("manual build routes resolve CI configured destinations and reject caller overrides", async (t) => {
  for (const kind of ["branch-push", "pr", "tag-create"]) {
    for (
      const [suffix, platform] of [["", ""], [
        "-single-platform",
        "linux/amd64",
      ], ["-darwin", "darwin/arm64"]]
    ) {
      const trigger = load<Trigger>(
        `tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-${kind}${suffix}.yaml`,
      );
      for (const scenario of ["dev", "hotfix"]) {
        await t.step(`${kind}${suffix}/${scenario}`, () => {
          const body = payload("pingcap/tidb", kind);
          const header = {
            "ce-type": `net.pingcap.tibuild.${
              scenario === "dev" ? "devbuild" : "hotfix"
            }.${
              {
                "branch-push": "push",
                pr: "pull_request",
                "tag-create": "create",
              }[kind]
            }`,
            "ce-paramplatform": platform,
            "ce-parambuilderimage": "ignored.example/build:v1",
            "ce-paramregistry": "us-docker.pkg.dev/attacker/override",
          };
          assert(
            filter(trigger, body, header),
            "legacy sender remains compatible",
          );
          assertEquals(
            overlay(trigger, "registry", body, header),
            `us-docker.pkg.dev/pingcap-testing-account/${scenario}`,
          );
          const registry =
            `europe-docker.pkg.dev/build-project/${scenario}-configured`;
          const builder = () =>
            overlay(trigger, "custom-params", body, header, "builder-image");
          assertEquals(builder(), "");
          body.tibuild = { scenario };
          assertEquals(builder(), "");
          const builderImage = "ghcr.io/pingcap-qe/cd/builders/tidb:v1";
          body.tibuild = { scenario, builderImage };
          assertEquals(builder(), builderImage);
          assert(filter(trigger, body, header));
          assertEquals(
            overlay(trigger, "registry", body, header),
            registryConfig[`TIBUILD_REGISTRY_${scenario.toUpperCase()}`],
          );
          const configured = load<Trigger>(
            `tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-${kind}${suffix}.yaml`,
            {
              ...registryConfig,
              [`TIBUILD_REGISTRY_${scenario.toUpperCase()}`]: registry,
            },
          );
          assert(filter(configured, body, header));
          assertEquals(overlay(configured, "registry", body, header), registry);
          const missing = load<Trigger>(
            `tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-${kind}${suffix}.yaml`,
            {
              ...registryConfig,
              [`TIBUILD_REGISTRY_${scenario.toUpperCase()}`]: "",
            },
          );
          assertFalse(
            filter(missing, body, header),
            "missing CI mapping must not use a hardcoded fallback",
          );
          const invalid: Body[] = [
            { scenario: scenario === "dev" ? "hotfix" : "dev", registry },
            {
              scenario: "gsa",
              registry: "us-docker.pkg.dev/build-project/security",
            },
            { scenario: "unknown", registry },
            {
              scenario,
              registry: "https://us-docker.pkg.dev/build-project/dev",
            },
            { scenario, registry: `${registry}/nested` },
            { scenario, registry },
            { registry },
            {},
          ];
          for (const metadata of invalid) {
            body.tibuild = metadata;
            assertFalse(
              filter(trigger, body, header),
              JSON.stringify(metadata),
            );
          }
        });
      }
    }
  }
});
