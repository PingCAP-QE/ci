// deno run --allow-read --allow-write --lock=tekton/tests/deno.lock tekton/generate-refresh.ts
import { parseAll, stringify } from "jsr:@std/yaml@1.0.9";

const dir = new URL("v1/triggers/triggers/env-gcp/", import.meta.url);
export const output = new URL("_/tibuild-refresh.yaml", dir);

// Deliberately opt in only official routes that have corresponding Tibuild products.
// A new github-branch-push trigger must not silently grant a new publish route.
const sources = [
  "_/git-push-branch-build-community-linux",
  "_/git-push-branch-build-community-darwin",
  "_/git-push-branch-build-enterprise",
  "_/git-push-branch-build-failpoint",
  "_/git-push-branch-build-ng",
  "pingcap/tidb/git-push-branch-build",
  "pingcap/tidb-binlog/git-push",
  "pingcap/tidb-tools/git-push",
  "pingcap/tidb-operator/git-push",
  "pingcap/tiproxy/git-push",
  "pingcap-inc/tici/git-push",
  "pingcap-inc/tici/git-push-darwin-amd64",
  "pingcap-inc/tici/git-push-darwin-arm64",
  "pingcap-inc/tidb/git-push",
  "pingcap-inc/ticdc/git-push",
  "tidbcloud/serverless/branch-push",
];

const platforms: Record<string, string[]> = {
  "build-component-linux": ["linux"],
  "build-serverless-linux": ["linux"],
  "build-component-darwin-mac-all-arch": ["darwin"],
  "build-component-darwin-mac": ["darwin"],
  "build-component-all-platforms-mac": ["linux", "darwin"],
};

// GitHub builds operate on components. Some components publish several products.
const aliases: Record<string, string[]> = {
  tidb: ["tidb", "br", "dumpling", "tidb-lightning"],
  ticdc: ["ticdc", "ticdc-newarch"],
  tiflow: ["ticdc", "dm"],
  ticse: ["tikv"],
  "tidb-binlog": ["tidb-binlog", "drainer", "pump"],
};

interface Source {
  metadata: { name: string; labels: { type: string; profile?: string } };
  spec: {
    template: { ref: string };
    interceptors: { params: { name: string; value: unknown }[] }[];
    bindings: { name?: string; value?: string; ref?: string }[];
  };
}

function derive(source: Source, os: string, split: boolean) {
  const trigger = structuredClone(source);
  const { metadata, spec } = trigger;
  if (metadata.labels.type !== "github-branch-push") throw Error(metadata.name);
  const edition = metadata.labels.profile ?? "community";
  metadata.name = "refresh-" + metadata.name + (split ? "-" + os : "");
  metadata.labels = { type: "tibuild-refresh" };
  const pinned = spec.bindings.find((b) => b.name === "arch")?.value;
  const targets = (pinned ? [pinned] : ["amd64", "arm64"]).map((a) =>
    os + "/" + a
  );
  const filter = spec.interceptors[0].params.find((p) => p.name === "filter");
  if (!filter || typeof filter.value !== "string") throw Error(metadata.name);
  // Only emit product clauses for repository literals present in this route.
  const allowed = [
    "pingcap/tidb",
    "pingcap-inc/tidb",
    "pingcap/ticdc",
    "pingcap-inc/ticdc",
    "pingcap/tiflow",
    "pingcap/ticse",
    "pingcap/tiflash",
    "pingcap/tiproxy",
    "pingcap/ng-monitoring",
    "pingcap/tidb-dashboard",
    "pingcap/tidb-binlog",
    "pingcap/tidb-tools",
    "pingcap/tidb-operator",
    "pingcap-inc/tici",
    "tikv/tikv",
    "tikv/pd",
    "tidbcloud/tidb-cse",
    "tidbcloud/pd-cse",
    "tidbcloud/tidb-operator-cse",
    "tidbcloud/cassandra-on-mysql",
    "tidbcloud/qdrant-on-tidb",
  ];
  const original = filter.value;
  const products = allowed.filter((repo) => original.includes("'" + repo + "'"))
    .map((repo) => {
      const name = repo.split("/")[1];
      return `  (body.repository.full_name == '${repo}' && body.tibuild.product in ${
        JSON.stringify(aliases[name] ?? [name])
      })`;
    });
  if (!products.length) throw Error(metadata.name);
  // el-tibuild admits only signed Refresh branch pushes without overrides.
  filter.value = `body.tibuild.edition == '${edition}' &&
body.tibuild.platform in ${JSON.stringify(targets)} &&
body.after.matches('^[0-9a-f]{40}$') &&
(
${products.join(" ||\n")}
) &&
body.repository.name == body.repository.full_name.split('/')[1] &&
(${original})`;
  spec.template.ref = os === "darwin"
    ? "build-component-darwin-mac"
    : "build-component-single-platform";
  let overlays = spec.interceptors[0].params.find((p) => p.name === "overlays");
  if (!overlays) {
    overlays = { name: "overlays", value: [] };
    spec.interceptors[0].params.push(overlays);
  }
  if (!Array.isArray(overlays.value)) throw Error(metadata.name);
  overlays.value.push({
    key: "tibuildBuildId",
    expression:
      "has(body.tibuild) && has(body.tibuild.buildId) && body.tibuild.buildId.matches('^[1-9][0-9]{0,18}$') ? body.tibuild.buildId : ''",
  });
  spec.bindings.push({
    name: "tibuild-build-id",
    value: "$(extensions.tibuildBuildId)",
  });
  if (!pinned) {
    overlays.value.push({
      key: "refreshArch",
      expression: "body.tibuild.platform.split('/')[1]",
    });
    spec.bindings.push({ name: "arch", value: "$(extensions.refreshArch)" });
  }
  spec.bindings.push({ name: "ce-context", value: "$(extensions.ce-context)" });
  return stringify(trigger as unknown as Record<string, unknown>, {
    lineWidth: -1,
  });
}

export function render() {
  const docs = [];
  for (const path of sources) {
    const raw = Deno.readTextFileSync(new URL(path + ".yaml", dir));
    for (const source of parseAll(raw) as Source[]) {
      const systems = platforms[source.spec.template.ref];
      for (const os of systems) {
        docs.push(
          "# Source: " + path + ".yaml\n" +
            derive(source, os, systems.length > 1),
        );
      }
    }
  }
  return "# Generated by tekton/generate-refresh.ts. Do not edit.\n" +
    docs.join("---\n");
}
if (import.meta.main) Deno.writeTextFileSync(output, render());
