import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { expandGlobSync } from "jsr:@std/fs@1.0.19/expand-glob";
import { load, root } from "./trigger-test-utils.ts";

// TiBuild's publish API only accepts a mutation from a principal it allows. A
// Tekton pod proves itself with its own service account token, so a task that
// calls a mutating route has to run on the `tibuild-publisher` account and send
// the token with the request.
//
// This is a regression guard: `deliver-binaries` used to post to the publisher
// as the namespace `default` account with no credential, the API answered 401,
// and the task printed the error body and kept going, so every TiUP delivery
// stopped while the pipelines stayed green.

const publisherAccount = "tibuild-publisher";
// Both build-package pipelines (linux and darwin-mac) run `deliver-binaries`,
// and the reference is templated (`pingcap-build-package-$(tt.params.os)`), so
// match the shared prefix.
const buildPackagePipelinePrefix = "pingcap-build-package-";

// The TCMS notification posts to a TiDB Cloud route, so it carries the same
// requirement.
const notifyTriggers = [
  "tekton/v1/triggers/triggers/env-gcp/_/notify/update-tcms-when-tidbx-image-distributed-to-clouds.yaml",
];

type TaskRunSpec = {
  pipelineTaskName?: string;
  serviceAccountName?: string;
};

type ResourceTemplate = {
  kind: string;
  spec: {
    pipelineRef?: { name?: string };
    serviceAccountName?: string;
    taskRunSpecs?: TaskRunSpec[];
    steps?: { script?: string }[];
    script?: string;
  };
};

type Template = { spec: { resourcetemplates: ResourceTemplate[] } };

// A Trigger embeds the TriggerTemplate it renders.
type TriggerTemplate = {
  spec: { template: { spec: { resourcetemplates: ResourceTemplate[] } } };
};

// Task and StepAction share the bit the test reads: an inline script.
type InlineScript = {
  spec: {
    steps?: { script?: string; env?: { name: string; value: string }[] }[];
    script?: string;
  };
};

const tokenDir = "/var/run/secrets/tibuild";
const tokenFile = `${tokenDir}/token`;
const service = "http://v2-tibuild-v2.tibuild.svc";

function templates(): string[] {
  return [
    ...expandGlobSync("tekton/v1/triggers/templates/**/*.yaml", {
      root: root.pathname,
    }),
  ]
    .map((entry) => entry.path)
    .filter((path) => !path.endsWith("kustomization.yaml"))
    .sort();
}

Deno.test("only build-package delivery tasks run on the publisher account", () => {
  let checked = 0;

  for (const path of templates()) {
    for (const run of load<Template>(path).spec.resourcetemplates) {
      if (run.kind !== "PipelineRun") continue;
      const pipeline = run.spec.pipelineRef?.name ?? "";
      if (!pipeline.startsWith(buildPackagePipelinePrefix)) continue;
      checked++;

      const specs = run.spec.taskRunSpecs ?? [];
      const deliveryTasks = ["deliver-binaries"];
      if (pipeline !== "pingcap-build-package-darwin-mac") {
        deliveryTasks.push("deliver-images");
      }
      for (const name of deliveryTasks) {
        const task = specs.find((spec) => spec.pipelineTaskName === name);
        assertEquals(
          task?.serviceAccountName,
          publisherAccount,
          `${path}: the account of ${name}`,
        );
      }

      // Build tasks run repository code and must not be able to enqueue delivery.
      for (const spec of specs) {
        if (deliveryTasks.includes(spec.pipelineTaskName ?? "")) continue;
        assert(
          spec.serviceAccountName !== publisherAccount,
          `${path}: ${spec.pipelineTaskName} shares the publisher account`,
        );
      }
    }
  }

  // The glob has to keep finding every template, or the check silently passes.
  assertEquals(checked, 13, "build-package PipelineRuns found");
});

Deno.test("curl reads the pod token only for in-cluster TiBuild requests", () => {
  for (
    const [path, base] of [
      ["tasks/delivery/pingcap-deliver-binaries", service],
      ["step-actions/submit-publish-images", service],
      ["step-actions/wait-publish-units", service],
      ["step-actions/request-kernel-image-sync", service + "/api/v2"],
      ["tasks/delivery/pingcap-notify-to-update-tcms-tidbx", null],
    ] as const
  ) {
    const file = `tekton/v1/${path}.yaml`;
    const { spec } = load<InlineScript>(file);
    const script = spec.script ?? spec.steps?.[0]?.script ?? "";
    assert(
      !script.includes("/var/run/secrets/kubernetes.io/serviceaccount"),
      file,
    );
    assert(script.includes(`--variable 'sa@${tokenFile}'`), file);
    assert(
      script.includes("--expand-header 'Authorization: Bearer {{sa:trim}}'"),
      file,
    );
    assert(!script.includes(`cat ${tokenFile}`), file);
    assert(script.includes("curl -q"), file);
    // Treat a redirect as a failed publication without sending a second request.
    assert(script.includes("--location --max-redirs 0"), file);
    assert(/--fail-with-body|-fsS/.test(script), file);
    if (base) {
      assert(script.includes(`[[ "$base" == "${base}" ]]`), file);
      assert(script.includes('"${auth[@]}"'), file);
    } else {
      // TCMS uses a fixed environment value instead of a publisher parameter.
      const env = spec.steps?.[0]?.env ?? [];
      assertEquals(
        env.find((v) => v.name === "PUBLISHER_BASE_URL")?.value,
        service + "/api/v2",
      );
    }
  }
});

Deno.test("only TiBuild steps mount the rotating publisher token", () => {
  const mount = { name: "tibuild-token", mountPath: tokenDir, readOnly: true };
  const tasks: Record<string, string[]> = {
    "delivery/pingcap-deliver-binaries": ["notify-tiup-publisher"],
    "delivery/pingcap-deliver-images": [
      "submit-to-publisher",
      "wait-for-publisher",
    ],
    "delivery/pingcap-notify-to-deliver-images-to-cloud-tidbx": [
      "request-kernel-image-sync",
    ],
    "delivery/pingcap-notify-to-update-tcms-tidbx": ["push-image-tag-records"],
    "release/tag-and-deliver-rc2ga-on-oci-artifacts": [
      "submit-images-to-publisher",
      "wait-for-publisher",
    ],
  };
  type Step = {
    name: string;
    ref?: { name: string };
    params?: { name: string; value: string }[];
    volumeMounts?: { name: string }[];
  };
  type Source = {
    serviceAccountToken?: {
      audience: string;
      expirationSeconds: number;
      path: string;
    };
  };
  type Volume = { name: string; projected?: { sources: Source[] } };
  type Task = {
    spec: { volumes?: Volume[]; steps: Step[]; stepTemplate?: Step };
  };

  function mountsToken(step: Step): boolean {
    if (!step.ref) {
      const volume = step.volumeMounts?.find((v) => v.name === mount.name);
      if (!volume) return false;
      assertEquals(volume, mount);
      return true;
    }
    // Tekton requires StepAction volume names to be parameter references.
    const binding = step.params?.find((p) => p.value === mount.name);
    if (!binding) return false;
    const action = load<{ spec: Step }>(
      `tekton/v1/step-actions/${step.ref.name}.yaml`,
    );
    assertEquals(action.spec.volumeMounts, [{
      ...mount,
      name: `$(params.${binding.name})`,
    }]);
    return true;
  }

  // A new consumer needs an explicit review of its identity and token scope.
  const found: Record<string, string[]> = {};
  const taskRoot = new URL("tekton/v1/tasks/", root).pathname;
  for (const entry of expandGlobSync("**/*.yaml", { root: taskRoot })) {
    if (entry.name === "kustomization.yaml") continue;
    const { spec } = load<Task>(entry.path);
    const tokens = spec.volumes?.filter((v) =>
      v.projected?.sources.some(
        (s) => s.serviceAccountToken?.audience === "tibuild",
      )
    );
    if (!tokens?.length) continue;
    const path = entry.path.slice(taskRoot.length).replace(/\.yaml$/, "");
    assertEquals(tokens, [{
      name: mount.name,
      projected: {
        sources: [{
          serviceAccountToken: {
            audience: "tibuild",
            expirationSeconds: 3600,
            path: "token",
          },
        }],
      },
    }], path);
    assert(
      !spec.stepTemplate?.volumeMounts?.some((v) => v.name === mount.name),
    );
    found[path] = spec.steps.filter(mountsToken).map((step) => step.name);
  }
  assertEquals(found, tasks);
});

Deno.test("the kernel-image TaskRun runs on the publisher account", () => {
  const runs = load<TriggerTemplate>(
    "tekton/v1/triggers/triggers/env-gcp/_/notify/notified-successful-image-delivery-tidbx.yaml",
  ).spec.template.spec.resourcetemplates;
  const taskRun = runs.find((run) => run.kind === "TaskRun");

  assert(taskRun, "the notify template must create a TaskRun");
  assertEquals(taskRun.spec.serviceAccountName, publisherAccount);
});

Deno.test("the notify TaskRuns run on the publisher account", () => {
  for (const path of notifyTriggers) {
    const runs =
      load<TriggerTemplate>(path).spec.template.spec.resourcetemplates;
    const taskRun = runs.find((run) => run.kind === "TaskRun");
    assert(taskRun, `${path} has no TaskRun`);
    assertEquals(
      taskRun!.spec.serviceAccountName,
      publisherAccount,
      `${path}: the account of the notify TaskRun`,
    );
  }
});

Deno.test("Linux binary builds and OCI publication use separate identities", () => {
  const gsa = load<TriggerTemplate>(
    "tekton/v1/triggers/triggers/env-gcp/_/fake-github/fake-github-gsa.yaml",
  );
  const runs = [
    ...templates().flatMap((path) =>
      load<Template>(path).spec.resourcetemplates
    ),
    ...gsa.spec.template.spec.resourcetemplates,
  ];
  let count = 0;
  for (const run of runs) {
    const specs = run.spec.taskRunSpecs ?? [];
    if (!specs.some((s) => s.pipelineTaskName === "build-binaries")) continue;
    count++;
    assert(!specs.some((s) => s.pipelineTaskName === "publish-binaries"));
    for (
      const [name, account] of Object.entries({
        "build-binaries": "build-reader",
        "build-images": "oci-writer",
      })
    ) {
      assertEquals(
        specs.find((s) => s.pipelineTaskName === name)?.serviceAccountName,
        account,
        name,
      );
    }
  }
  assertEquals(count, 9);
  const publish = load<{ spec: { workspaces: unknown[] } }>(
    "tekton/v1/tasks/pingcap-build-images.yaml",
  );
  assertEquals(publish.spec.workspaces, [{ name: "source", readOnly: true }]);
});
