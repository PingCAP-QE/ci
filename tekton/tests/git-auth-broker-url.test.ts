import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { expandGlobSync } from "jsr:@std/fs@1.0.19/expand-glob";
import { load, root } from "./trigger-test-utils.ts";

// The GitHub token broker URL is an environment fact, not a pipeline fact. It
// must reach the pipeline from the trigger binding of the cluster that runs the
// build (GCP today: https://github-token-broker-gcp.pingcap.net), never from a
// default baked into a Task, Pipeline or StepAction — a hardcoded default there
// silently sends another environment's builds to the wrong endpoint, and it did
// until this test existed.

const GCP_BROKER_URL = "https://github-token-broker-gcp.pingcap.net";

const BUILDER_FILES = [
  "tekton/v1/step-actions/setup-git-auth.yaml",
  "tekton/v1/tasks/pingcap-git-clone.yaml",
  "tekton/v1/tasks/pingcap-build-binaries-linux.yaml",
  "tekton/v1/pipelines/pingcap-build-package-linux.yaml",
];

const LINUX_TEMPLATES = [
  "build-component-linux",
  "build-component-single-platform",
  "build-component-all-platforms-mac",
  "build-serverless-linux",
];

const GCP_BINDINGS = [
  "gcp-classic-build-params.yaml",
  "gcp-dev-build-params.yaml",
  "gcp-hotfix-build-params.yaml",
  "gcp-internal-build-params.yaml",
  "gcp-ng-build-params.yaml",
  "gcp-test-tools-build-params.yaml",
];

interface Param {
  name: string;
  default?: string;
  description?: string;
  value?: string;
}

interface Doc {
  spec?: { params?: Param[]; resourcetemplates?: unknown[] };
}

interface AnyDoc {
  spec?: { params?: Param[] };
}

function read(path: string): string {
  return Deno.readTextFileSync(new URL(path, root));
}

Deno.test("no task, pipeline or step action defaults the broker URL", () => {
  for (const path of BUILDER_FILES) {
    const text = read(path);
    assert(
      !text.includes("github-token-broker."),
      `${path} must not name a broker endpoint: the trigger decides it per environment`,
    );
    for (const doc of [load<AnyDoc>(path)]) {
      for (const param of doc.spec?.params ?? []) {
        if (!/broker.?url/i.test(param.name)) continue;
        assertEquals(
          param.default,
          undefined,
          `${path}: param ${param.name} must not have a default`,
        );
      }
    }
  }
});

Deno.test("every linux PipelineRun in every trigger template forwards the broker URL", () => {
  // Scan all templates, not just the shared `_/` set: per-owner overrides live
  // under `pingcap/` and `tikv/` and one of them (`pingcap/ctl`) renders the
  // linux pipeline for darwin targets, so a name-based scan of `_/` misses it.
  let linuxRuns = 0;
  const templatesDir = new URL("tekton/v1/triggers/templates/", root);
  for (const entry of expandGlobSync("**/*.yaml", {
    root: templatesDir.pathname,
    exclude: ["**/kustomization.yaml"],
  })) {
    const base = templatesDir.pathname.replace(/\/?$/, "/");
    const rel = entry.path.startsWith(base)
      ? entry.path.slice(base.length)
      : entry.path.replace(/^.*templates\//, "");
    const doc = load<Doc>(`tekton/v1/triggers/templates/${rel}`);
    const declared = (doc.spec?.params ?? []).find(
      (p) => p.name === "git-auth-broker-url",
    );
    const runs = (doc.spec as {
      resourcetemplates?: {
        kind?: string;
        spec?: { pipelineRef?: { name?: string }; params?: Param[] };
      }[];
    })?.resourcetemplates ?? [];
    for (const run of runs) {
      if (run.kind !== "PipelineRun") continue;
      const pipeline = run.spec?.pipelineRef?.name ?? "";
      // The darwin pipeline has no broker params at all.
      if (pipeline.includes("darwin")) continue;
      linuxRuns += 1;
      assert(
        declared,
        `tekton/v1/triggers/templates/${rel} renders ${pipeline} but does not declare git-auth-broker-url`,
      );
      assertEquals(
        declared?.default,
        undefined,
        `tekton/v1/triggers/templates/${rel}: the template must not default git-auth-broker-url`,
      );
      const passed = (run.spec?.params ?? []).find(
        (p) => p.name === "git-auth-broker-url",
      );
      assertEquals(
        passed?.value,
        "$(tt.params.git-auth-broker-url)",
        `tekton/v1/triggers/templates/${rel}: the ${pipeline} PipelineRun must pass git-auth-broker-url through`,
      );
    }
  }
  assert(linuxRuns > 0, "expected at least one linux PipelineRun");
});

Deno.test("every GCP build binding sets the gateway URL", () => {
  for (const name of GCP_BINDINGS) {
    const path = `tekton/v1/triggers/bindings/${name}`;
    const doc = load<{ spec?: { params?: Param[] } }>(path);
    const param = (doc.spec?.params ?? []).find(
      (p) => p.name === "git-auth-broker-url",
    );
    assertEquals(
      param?.value,
      GCP_BROKER_URL,
      `${path} must set git-auth-broker-url to the GCP gateway`,
    );
  }
});

Deno.test("serverless triggers supply the broker URL themselves", () => {
  // These two triggers render `build-serverless-linux` without any of the
  // gcp-*-build-params bindings, so they carry the value inline.
  for (const name of ["branch-push.yaml", "tag-create.yaml"]) {
    const path =
      `tekton/v1/triggers/triggers/env-gcp/tidbcloud/serverless/${name}`;
    const doc = load<{
      spec?: { bindings?: { name?: string; value?: string }[] };
    }>(path);
    const inline = (doc.spec?.bindings ?? []).find(
      (b) => b.name === "git-auth-broker-url",
    );
    assertEquals(
      inline?.value,
      GCP_BROKER_URL,
      `${path} must supply git-auth-broker-url for the serverless template`,
    );
  }
});
