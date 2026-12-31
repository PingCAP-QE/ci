import { assertEquals } from "jsr:@std/assert@1.0.11";
import { evaluate, load } from "./trigger-test-utils.ts";

const service = "http://v2-tibuild-v2.tibuild.svc";
type Param = {
  enum?: string[];
  name: string;
  default?: string;
  value?: string;
};

Deno.test("Linux image delivery requires a publisher and the multi_arch_tags: substring", async (test) => {
  const { spec } = load<{
    spec: {
      tasks: {
        name: string;
        when: (
          | { input: string; operator: string; values: string[] }
          | { cel: string }
        )[];
      }[];
    };
  }>("tekton/v1/pipelines/pingcap-build-package-linux.yaml");
  const delivery = spec.tasks.find((task) => task.name === "deliver-images")!;
  const singleArch = `images:
- repo: registry/image
  tag: "latest_linux_amd64"
  digest: 'sha256:abcd'
`;
  const multiArch = singleArch + '  multi_arch_tags: ["latest", "v1"]';
  for (
    const [name, publisher, pushed, expected] of [
      ["inline tags", service, multiArch, true],
      [
        "block tags",
        service,
        singleArch + "  multi_arch_tags:\n    - latest\n",
        true,
      ],
      [
        "mixed images",
        service,
        singleArch + "- repo: registry/other\n  multi_arch_tags: [v1]",
        true,
      ],
      ["single-arch", service, singleArch.trimEnd(), false],
      ["missing colon", service, "multi_arch_tags", false],
      ["empty tags", service, singleArch + "  multi_arch_tags: []", true],
      ["null tags", service, singleArch + "  multi_arch_tags: null", true],
      ["comment", service, singleArch + "  # multi_arch_tags: [latest]", true],
      ["empty result", service, "", false],
      ["empty mapping", service, "{}", false],
      ["quoted empty mapping", service, '"{}"', false],
      ["empty publisher", "", multiArch, false],
      ["disabled publisher", "false", multiArch, false],
    ] as const
  ) {
    await test.step(name, () => {
      const matches = delivery.when.every((condition) => {
        if ("cel" in condition) {
          // Tekton substitutes the raw result before CEL parses the expression.
          const expression = condition.cel.replaceAll(
            "$(tasks.build-images.results.pushed)",
            () => pushed,
          );
          return evaluate(expression, {}) === true;
        }
        assertEquals(condition.input, "$(params.publisher-url)");
        assertEquals(condition.operator, "notin");
        return !condition.values.includes(publisher);
      });
      assertEquals(matches, expected);
    });
  }
});

Deno.test("image delivery always submits and waits through TiBuild", () => {
  const { spec } = load<{
    spec: {
      params: Param[];
      steps: { ref?: { name: string }; when?: unknown; params?: Param[] }[];
    };
  }>("tekton/v1/tasks/delivery/pingcap-deliver-images.yaml");
  assertEquals(
    spec.params.find((p) => p.name === "publisher-url")?.default,
    service,
  );
  const actions = spec.steps.filter((step) => step.ref);
  assertEquals(actions.map((step) => step.ref?.name), [
    "submit-publish-images",
    "wait-publish-units",
  ]);
  for (const step of actions) {
    assertEquals(step.when, undefined);
    assertEquals(publisher(step.params ?? []), "$(params.publisher-url)");
  }
});

function publisher(params: Param[]) {
  return params.find((p) => p.name === "publisher-url")?.value;
}

Deno.test("build bindings select the publisher for both artifact types", () => {
  for (const profile of ["classic", "internal", "ng", "hotfix", "dev"]) {
    const { spec } = load<{ spec: { params: Param[] } }>(
      `tekton/v1/triggers/bindings/gcp-${profile}-build-params.yaml`,
    );
    assertEquals(
      publisher(spec.params),
      ["dev", "hotfix"].includes(profile) ? "" : service,
      profile,
    );
  }
  for (const event of ["branch-push", "tag-create"]) {
    const { spec } = load<{ spec: { bindings: Param[] } }>(
      `tekton/v1/triggers/triggers/env-gcp/tidbcloud/serverless/${event}.yaml`,
    );
    assertEquals(publisher(spec.bindings), service, event);
  }
});

Deno.test("Linux and GA pipelines forward the same publisher to delivery tasks", () => {
  for (
    const [pipeline, names] of [
      ["pingcap-build-package-linux", ["deliver-binaries", "deliver-images"]],
      ["pingcap-release-ga", ["deliver-binaries", "deliver-images"]],
    ] as const
  ) {
    const { spec } = load<
      { spec: { tasks: { name: string; params: Param[] }[] } }
    >(
      `tekton/v1/pipelines/${pipeline}.yaml`,
    );
    for (const name of names) {
      const task = spec.tasks.find((task) => task.name === name)!;
      assertEquals(publisher(task.params), "$(params.publisher-url)", name);
    }
  }
});

Deno.test("GA separates tagging from TiBuild and gates release on both deliveries", () => {
  type Task = {
    name: string;
    taskRef: { name: string };
    params: Param[];
    runAfter?: string[];
    when?: unknown;
    onError?: string;
  };
  const { spec } = load<{ spec: { tasks: Task[]; params: Param[] } }>(
    "tekton/v1/pipelines/pingcap-release-ga.yaml",
  );
  const task = (name: string) => spec.tasks.find((t) => t.name === name)!;
  const endpoint = spec.params.find((p) => p.name === "publisher-url")!;
  assertEquals(endpoint.default, service);
  assertEquals(endpoint.enum, [service, service + "/"]);
  const binaries = load<{ spec: { params: Param[] } }>(
    "tekton/v1/tasks/delivery/pingcap-deliver-binaries.yaml",
  );
  assertEquals(
    binaries.spec.params.find((p) => p.name === "src-type")?.enum?.includes(
      "oci-urls",
    ),
    true,
  );
  const tag = task("ga-tag-oci-artifacts");
  assertEquals(tag.taskRef.name, "tag-rc2ga-on-oci-artifacts");
  assertEquals(publisher(tag.params), undefined);
  const manifest = load<
    { spec: { results: { name: string }[]; steps: { script: string }[] } }
  >(
    "tekton/v1/tasks/release/tag-rc2ga-on-oci-artifacts.yaml",
  );
  assertEquals(manifest.spec.results.map((r) => r.name), [
    "packages",
    "images",
  ]);
  assertEquals(manifest.spec.steps.length, 1);
  const script = manifest.spec.steps[0].script;
  assertEquals(/serviceaccount|publish\/|publisher-url/.test(script), false);
  for (
    const [name, result, format] of [
      ["deliver-binaries", "packages", "oci-urls"],
      ["deliver-images", "images", "images-info"],
    ]
  ) {
    const delivery = task(name);
    assertEquals(delivery.taskRef.name, "pingcap-" + name);
    assertEquals(delivery.when, undefined);
    assertEquals(delivery.onError, undefined);
    assertEquals(script.includes("$(results." + result + ".path)"), true);
    const params = Object.fromEntries(
      delivery.params.map((p) => [p.name, p.value]),
    );
    assertEquals(
      params.src,
      "$(tasks.ga-tag-oci-artifacts.results." + result + ")",
    );
    assertEquals(params["src-type"], format);
    assertEquals(params["notify-webhook-url"], "");
    if (name === "deliver-images") {
      assertEquals(params["publish-wait-timeout-seconds"], "3600");
      assertEquals(delivery.runAfter, ["deliver-binaries"]);
    }
  }
  for (
    const next of [
      "create-releases",
      "wait-delivery-tiup",
      "wait-delivery-images",
    ]
  ) {
    assertEquals(task(next).runAfter, ["deliver-images"]);
  }
});

Deno.test("GA validates the entire package batch and stops on delivery errors", () => {
  const { spec } = load<{ spec: { steps: { script: string }[] } }>(
    "tekton/v1/tasks/delivery/pingcap-deliver-binaries.yaml",
  );
  const dir = Deno.makeTempDirSync();
  try {
    const first = "registry:5000/product/pkg:v1_linux_amd64";
    const second = "registry:5000/product/pkg:v1_linux_arm64";
    const run = (refs: string[], fail = false) => {
      Deno.writeTextFileSync(dir + "/calls", "");
      // Record each JSON body instead of contacting a publisher.
      const script = `curl() {
        while [[ "$1" != -d ]]; do shift; done
        jq -er '.artifact_url' "\${2#@}" >> calls
        return ${fail ? 22 : 0}
      }
      ` + spec.steps[0].script.replaceAll("/workspace/", "./");
      Deno.writeTextFileSync(dir + "/deliver", script);
      const result = new Deno.Command("sh", {
        args: ["-c", "bash deliver"],
        cwd: dir,
        env: {
          SRC_TYPE: "oci-urls",
          SRC: JSON.stringify(refs),
          PUBLISHER_URL: service,
        },
      }).outputSync();
      return [result.success, Deno.readTextFileSync(dir + "/calls").trim()];
    };
    assertEquals(run([first, second]), [true, first + "\n" + second]);
    assertEquals(run([]), [false, ""]);
    assertEquals(run([first, "registry:5000/product/missing-tag"]), [
      false,
      "",
    ]);
    assertEquals(run([first, second], true), [false, first]);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
