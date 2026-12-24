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
const notifyTasks = [
  "tekton/v1/tasks/delivery/pingcap-notify-to-update-tcms-tidbx.yaml",
];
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
  spec: { steps?: { script?: string }[]; script?: string };
};

const tokenFile = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const bearerHeader = "Authorization: Bearer ${token}";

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

Deno.test("the delivery tasks send the service account token", () => {
  const deliverScript = load<InlineScript>(
    "tekton/v1/tasks/delivery/pingcap-deliver-binaries.yaml",
  ).spec.steps?.[0]?.script ?? "";

  assert(
    deliverScript.includes(tokenFile),
    "pingcap-deliver-binaries must read the pod's service account token",
  );
  assert(
    deliverScript.includes(bearerHeader),
    "pingcap-deliver-binaries must send the token as a bearer credential",
  );
  assert(
    deliverScript.includes("--fail-with-body"),
    "pingcap-deliver-binaries must fail the step on a denial instead of printing it",
  );

  const imageScript = load<InlineScript>(
    "tekton/v1/step-actions/submit-publish-images.yaml",
  ).spec.script ?? "";

  assert(
    imageScript.includes(tokenFile),
    "read the pod token for image delivery",
  );
  assert(imageScript.includes(bearerHeader), "authenticate image submissions");
  assert(imageScript.includes("curl -f"), "fail on a rejected submission");

  const pollScript = load<InlineScript>(
    "tekton/v1/step-actions/wait-publish-units.yaml",
  ).spec.script ?? "";
  assert(
    pollScript.includes('[[ "$base" == "http://v2-tibuild-v2.tibuild.svc" ]]'),
    "only send the token to the internal TiBuild service",
  );
  assert(pollScript.includes(tokenFile), "read the pod token when polling");
  assert(pollScript.includes(bearerHeader), "authenticate image status reads");
  assert(pollScript.includes("curl -q -fsS"), "fail on a rejected poll");

  const kernelScript = load<InlineScript>(
    "tekton/v1/step-actions/request-kernel-image-sync.yaml",
  ).spec.script ?? "";

  assert(
    kernelScript.includes(tokenFile),
    "request-kernel-image-sync must read the pod's service account token",
  );
  assert(
    kernelScript.includes(bearerHeader),
    "request-kernel-image-sync must send the token as a bearer credential",
  );
});

Deno.test("the kernel-image TaskRun runs on the publisher account", () => {
  const runs = load<TriggerTemplate>(
    "tekton/v1/triggers/triggers/env-gcp/_/notify/notified-successful-image-delivery-tidbx.yaml",
  ).spec.template.spec.resourcetemplates;
  const taskRun = runs.find((run) => run.kind === "TaskRun");

  assert(taskRun, "the notify template must create a TaskRun");
  assertEquals(taskRun.spec.serviceAccountName, publisherAccount);
});

Deno.test("the notify tasks send the service account token", () => {
  for (const path of notifyTasks) {
    const task = load<InlineScript>(path);
    const script = [
      task.spec.script ?? "",
      ...(task.spec.steps ?? []).map((step) => step.script ?? ""),
    ].join("\n");
    assert(
      script.includes(tokenFile),
      `${path} must read the pod's service account token`,
    );
    assert(
      script.includes(bearerHeader),
      `${path} must send the token as a bearer credential`,
    );
  }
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
