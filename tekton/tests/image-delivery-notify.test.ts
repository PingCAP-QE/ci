import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { load } from "./trigger-test-utils.ts";

type NotificationTask = {
  metadata: { name: string };
  spec: {
    params: { name: string }[];
    steps: { name: string; args: string[]; script: string }[];
  };
};

const task = load<NotificationTask>(
  "tekton/v1/tasks/delivery/pingcap-notify-image-delivery-tidbx.yaml",
);

type NotificationTrigger = {
  spec: {
    bindings: { name?: string }[];
    template: {
      spec: {
        params: { name: string }[];
        resourcetemplates: {
          spec: {
            serviceAccountName?: string;
            taskRef: { name: string };
            params: { name: string; value: string }[];
          };
        }[];
      };
    };
  };
};

Deno.test("image delivery notification has no publisher parameters or account", () => {
  const trigger = load<NotificationTrigger>(
    "tekton/v1/triggers/triggers/env-gcp/_/notify/notify-when-tidbx-image-distributed-to-clouds.yaml",
  );
  const params = ["images", "target_images", "stage"];
  assertEquals(task.spec.params.map((param) => param.name), params);
  assertEquals(
    trigger.spec.bindings.filter((binding) => binding.name).map((binding) =>
      binding.name
    ),
    params,
  );
  const template = trigger.spec.template.spec;
  assertEquals(template.params.map((param) => param.name), params);
  const [run] = template.resourcetemplates;
  assertEquals(run.spec.taskRef.name, task.metadata.name);
  assertEquals(run.spec.serviceAccountName, undefined);
  assertEquals(
    run.spec.params,
    params.map((name) => ({ name, value: `$(tt.params.${name})` })),
  );
});

Deno.test("image delivery sends only its delivery summary to the stage's Lark webhook", () => {
  const tmp = Deno.makeTempDirSync();
  try {
    const sources = ["registry.example/pingcap/tidbx:v7.5.0-nextgen.202611.1"];
    const targets = [
      "cloud.example/region-a/tidbx:v7.5.0-nextgen.202611.1",
      "cloud.example/region-b/tidbx:v7.5.0-nextgen.202611.1",
    ];
    const values: Record<string, string> = {
      "$(params.stage)": "prod",
      "$(params.images)": JSON.stringify(sources),
      "$(params.target_images)": JSON.stringify(targets),
    };
    const webhook = "https://lark.example/webhook/prod";
    Deno.writeTextFileSync(`${tmp}/prod_lark_webhook`, webhook);
    Deno.writeTextFileSync(`${tmp}/calls.jsonl`, "");

    // Run every step from the actual Task. Intercept curl before any network
    // request and record each destination and JSON body, including any extra
    // API or ticket notification that might accidentally be reintroduced.
    const mockCurl = `#!/bin/sh
        set -eu
        body=""
        url=""
        while [ "$#" -gt 0 ]; do
          case "$1" in
            -d) body="\${2#@}"; shift 2 ;;
            -H|-X) shift 2 ;;
            --*) shift ;;
            *) url="$1"; shift ;;
          esac
        done
        jq -cn --arg url "$url" --slurpfile body "$body" \\
          '{url: $url, body: $body[0]}' >> "$NOTIFY_CALLS"
    `;
    Deno.writeTextFileSync(`${tmp}/curl`, mockCurl, { mode: 0o700 });
    for (const step of task.spec.steps) {
      const script = step.script.replaceAll(
        "$(workspaces.notify-config.path)",
        tmp,
      );
      const scriptPath = `${tmp}/${step.name}`;
      Deno.writeTextFileSync(scriptPath, script, { mode: 0o700 });
      const result = new Deno.Command("sh", {
        args: [
          "-c",
          'exec "$@"',
          "--",
          scriptPath,
          ...step.args.map((arg) => values[arg] ?? arg),
        ],
        env: {
          PATH: `${tmp}:${Deno.env.get("PATH")}`,
          NOTIFY_CALLS: `${tmp}/calls.jsonl`,
        },
        stdout: "piped",
        stderr: "piped",
      }).outputSync();
      assert(result.success, new TextDecoder().decode(result.stderr));
    }
    const calls = Deno.readTextFileSync(`${tmp}/calls.jsonl`).trim().split("\n")
      .map((line) => JSON.parse(line));
    assertEquals(calls, [{
      url: webhook,
      body: {
        msg_type: "text",
        content: {
          text: "The Images are delivered to cloud registries of prod env.\n" +
            `Sources:\n${sources.join("\n")}\nTargets:\n${targets.join("\n")}`,
        },
      },
    }]);
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
