import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { parseAll } from "jsr:@std/yaml@1.0.9";
import { output, render } from "../generate-refresh.ts";
import {
  type Body,
  filter,
  load,
  overlay,
  sha,
  type Trigger,
} from "./trigger-test-utils.ts";

const manifest = Deno.readTextFileSync(output);
const routes = parseAll(
  manifest,
) as (Trigger & { metadata: { name: string; labels: { type: string } } })[];
const headers = { "ce-type": "net.pingcap.tibuild.devbuild.push" };

function event(
  repo = "pingcap/tidb",
  branch = "master",
  product = "tidb",
  edition = "community",
  platform = "linux/amd64",
) {
  return {
    repository: { full_name: repo, name: repo.split("/")[1] },
    ref: "refs/heads/" + branch,
    after: sha,
    deleted: false,
    tibuild: { scenario: "refresh", product, edition, platform },
  };
}

Deno.test("refresh triggers track official branch push rules and bindings", () => {
  assertEquals(manifest, render(), "Run tekton/generate-refresh.ts");
  for (const route of routes) {
    assertEquals(route.metadata.labels, { type: "tibuild-refresh" });
    assert(
      route.spec.bindings?.some((b) =>
        b.name === "ce-context" && b.value === "$(extensions.ce-context)"
      ),
    );
    assert(route.spec.bindings?.some((b) => b.ref === "github-branch-push"));
    type Param = { name?: string; value?: string; ref?: string };
    const params = route.spec.bindings!.flatMap((b): Param[] =>
      b.ref
        ? load<{ spec: { params: Param[] } }>(
          "tekton/v1/triggers/bindings/" + b.ref + ".yaml",
        ).spec.params
        : [b]
    );
    const bound = Object.fromEntries(params.map((p) => [p.name, p.value]));
    assertEquals(bound["git-revision"], "$(body.after)");
    assertEquals(bound["publisher-url"], "http://v2-tibuild-v2.tibuild.svc");
    assert(
      bound.registry?.startsWith("us-docker.pkg.dev/pingcap-testing-account/"),
    );
    assertEquals(bound["force-builder-image"], undefined);
    const template = load<
      {
        spec: {
          resourcetemplates: {
            metadata: { annotations: Record<string, string> };
          }[];
        };
      }
    >(
      "tekton/v1/triggers/templates/_/" + route.spec.template.ref + ".yaml",
    );
    assertEquals(template.spec.resourcetemplates.length, 1);
    const annotations = template.spec.resourcetemplates[0].metadata.annotations;
    assertEquals(
      annotations["tekton.dev/ce-context"],
      "$(tt.params.ce-context)",
    );
    assertEquals(
      annotations["tibuild.pingcap.net/platform"],
      "$(tt.params.os)/$(tt.params.arch)",
    );
  }
});

Deno.test("each refresh request selects one official route and one architecture", () => {
  const covered = new Set<string>();
  for (
    const [repo, branch, product, edition, os] of [
      ["pingcap/tidb", "master", "tidb", "community", "linux"],
      ["pingcap/tidb", "master", "br", "community", "darwin"],
      ["pingcap/tiflash", "feature/fts", "tiflash", "community", "darwin"],
      ["pingcap/tidb", "master", "tidb", "enterprise", "linux"],
      ["tikv/pd", "release-8.5", "pd", "failpoint", "linux"],
      ["pingcap/ticse", "dedicated", "tikv", "nextgen", "linux"],
      [
        "pingcap/tiproxy",
        "release-nextgen-202601",
        "tiproxy",
        "nextgen",
        "linux",
      ],
      [
        "pingcap/tidb",
        "feature/release-8.5-test",
        "tidb",
        "enterprise-without-plugins",
        "linux",
      ],
      ["pingcap/tidb-binlog", "release-7.5", "pump", "community", "linux"],
      ["pingcap/tidb-binlog", "release-7.5", "drainer", "community", "darwin"],
      ["pingcap/tidb-tools", "master", "tidb-tools", "community", "linux"],
      ["pingcap/tidb-tools", "master", "tidb-tools", "community", "darwin"],
      ["pingcap/tidb-operator", "main", "tidb-operator", "community", "linux"],
      ["pingcap/tiproxy", "master", "tiproxy", "community", "linux"],
      ["pingcap-inc/tici", "master", "tici", "community", "linux"],
      ["pingcap-inc/tici", "master", "tici", "community", "darwin"],
      [
        "pingcap-inc/tidb",
        "feature/release-8.5.5-active-active",
        "tidb",
        "community",
        "linux",
      ],
      [
        "pingcap-inc/ticdc",
        "feature/release-8.5.5-active-active",
        "ticdc",
        "community",
        "linux",
      ],
      [
        "tidbcloud/qdrant-on-tidb",
        "main",
        "qdrant-on-tidb",
        "community",
        "linux",
      ],
    ]
  ) {
    for (const arch of ["amd64", "arm64"]) {
      const body = event(repo, branch, product, edition, os + "/" + arch);
      const hits = routes.filter((t) => filter(t, body, headers));
      assertEquals(hits.length, 1, JSON.stringify(body));
      const [t] = hits;
      covered.add(t.metadata.name);
      assertEquals(
        t.spec.template.ref,
        os === "linux"
          ? "build-component-single-platform"
          : "build-component-darwin-mac",
      );
      const binding = t.spec.bindings!.find((b) => b.name === "arch")!.value;
      assertEquals(
        binding === "$(extensions.refreshArch)"
          ? overlay(t, "refreshArch", body, headers)
          : binding,
        arch,
      );
      if (edition === "nextgen") {
        assertEquals(
          overlay(t, "profile", body, headers),
          product === "tiproxy" ? "release" : "nextgen",
        );
        assertEquals(overlay(t, "component", body, headers), product);
      }
    }
  }
  assertEquals(covered.size, routes.length);
});

Deno.test("shared push type selects exactly one receiver based on the signed scenario", () => {
  const ordinary = ["", "-single-platform", "-darwin"].map((suffix) =>
    load<Trigger>(
      `tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-branch-push${suffix}.yaml`,
    )
  );
  const push = event();
  const h = {
    ...headers,
    "ce-paramplatform": "linux/amd64",
    "ce-paramproduct": "tidb",
  };
  for (const scenario of ["dev", "hotfix", "refresh"]) {
    const body = { ...push, tibuild: { ...push.tibuild, scenario } };
    // Header metadata cannot redirect a signed request.
    const conflicting = {
      ...h,
      "ce-paramscenario": scenario === "refresh" ? "dev" : "refresh",
    };
    assertEquals(
      ordinary.filter((t) => filter(t, body, conflicting)).length,
      scenario === "refresh" ? 0 : 1,
    );
    assertEquals(
      routes.filter((t) => filter(t, body, conflicting)).length,
      scenario === "refresh" ? 1 : 0,
    );
  }
  const invalid: Body[] = [
    { ...push, tibuild: {} },
    { ...push, tibuild: { ...push.tibuild, scenario: "gsa" } },
    { repository: push.repository, ref: push.ref, after: push.after },
  ];
  for (const body of invalid) {
    assert(!routes.some((t) => filter(t, body, h)));
  }
});

Deno.test("dev, hotfix, mismatched and unsupported refresh events cannot publish", () => {
  const body = event();
  for (const type of ["devbuild.create", "hotfix.push", "refresh.push"]) {
    assert(
      !routes.some((t) =>
        filter(t, body, {
          "ce-type": "net.pingcap.tibuild." + type,
        })
      ),
    );
  }
  for (
    const invalid of [
      event("tidbcloud/cloud-storage-engine", "dedicated", "tikv", "nextgen"),
      event("tidbcloud/tiflash-cse", "dedicated", "tiflash", "nextgen"),
      { ...body, tibuild: { ...body.tibuild, scenario: "dev" } },
      { ...body, tibuild: { ...body.tibuild, scenario: "hotfix" } },
      { ...body, tibuild: { ...body.tibuild, registry: "override" } },
      { ...body, tibuild: { ...body.tibuild, builderImage: "override" } },
      { ...body, after: "master" },
      { ...body, ref: "refs/tags/v8.5.1" },
      { ...body, repository: { ...body.repository, name: "tikv" } },
      event("fork/tidb"),
      event("pingcap/tidb", "master", "tikv"),
      event("pingcap/tidb", "other"),
      event("pingcap/tidb", "master", "tidb", "community", "linux"),
      event("pingcap/tidb", "master", "tidb", "enterprise", "darwin/arm64"),
      event("pingcap/tidb", "master", "tidb", "rust"),
      event("tikv/tikv", "master", "tikv", "nextgen"),
      event(
        "pingcap/tidb",
        "feature/test",
        "tidb",
        "community",
        "darwin/amd64",
      ),
    ]
  ) {
    assertEquals(
      routes.filter((t) => filter(t, invalid, headers)),
      [],
      JSON.stringify(invalid),
    );
  }
});
