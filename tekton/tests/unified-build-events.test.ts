import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1.0.11";
import {
  type Body,
  filter,
  load,
  matchingBuildGroups,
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
Deno.test("listener selects exactly one build group for each supported event", () => {
  for (const [kind, action] of Object.entries(kinds)) {
    const body = payload("pingcap/tidb", kind);
    const header = {
      "ce-type": "net.pingcap.tibuild.devbuild." + action,
      "ce-paramscenario": "gsa",
    };
    const expected: Record<string, string[]> = {
      dev: ["fake-github-" + kind],
      hotfix: ["fake-github-" + kind],
      gsa: kind === "pr" ? ["fake-github-gsa"] : [],
      refresh: kind === "branch-push" ? ["tibuild-refresh"] : [],
      unknown: [],
    };
    for (const [scenario, groups] of Object.entries(expected)) {
      body.tibuild = { scenario };
      assertEquals(
        matchingBuildGroups(body, header),
        groups,
        kind + "/" + scenario,
      );
      body.tibuild = { scenario, registry: "override" };
      assertEquals(matchingBuildGroups(body, header), []);
    }
  }
});

Deno.test("ordinary routes require matching unified event types and signed scenarios", async (t) => {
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
      for (const scenario of ["dev", "hotfix"]) {
        await t.step(`${kind}${suffix}/${scenario}`, () => {
          const body = payload("pingcap/tidb", kind);
          body.tibuild = { scenario };
          const headers = {
            "ce-type": `net.pingcap.tibuild.devbuild.${action}`,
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
          for (
            const invalidType of [
              `hotfix.${action}`,
              "gsa.pull_request",
              "refresh.push",
              ...Object.values(kinds).filter((other) => other !== action).map((
                other,
              ) => "devbuild." + other),
              "devbuild." + action + ".extra",
            ]
          ) {
            assertFalse(
              filter(route, body, {
                ...headers,
                "ce-type": "net.pingcap.tibuild." + invalidType,
              }),
              invalidType,
            );
          }
          assertFalse(filter(route, body, { ...headers, "ce-type": "" }));
          assertFalse(filter(route, payload("pingcap/tidb", kind), headers));
          for (
            const invalid of [{ scenario: "refresh" }, {}, { scenario: "" }, {
              scenario: "unknown",
            }, {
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
});

Deno.test("unified GSA PR events select only the private receiver", () => {
  const gsa = load<Trigger>(`${directory}fake-github-gsa.yaml`);
  const ordinary = load<Trigger>(
    `${directory}fake-github-pr-single-platform.yaml`,
  );
  const body = payload("pingcap/tidb-ghsa-aaaa-bbbb-cccc", "pr");
  body.tibuild = { scenario: "gsa" };
  const headers = {
    "ce-type": "net.pingcap.tibuild.devbuild.pull_request",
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
  assertFalse(filter(gsa, { ...body, tibuild: {} }, headers));
  for (
    const action of [
      "devbuild.push",
      "devbuild.create",
      "gsa.pull_request",
      "hotfix.pull_request",
      "devbuild.pull_request.extra",
    ]
  ) {
    assertFalse(
      filter(gsa, body, {
        "ce-type": "net.pingcap.tibuild." + action,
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
