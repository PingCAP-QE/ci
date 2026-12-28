import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { load } from "./trigger-test-utils.ts";

Deno.test("Linux checkout bounds each attempt and keeps two retries", () => {
  type Task = { name: string; timeout?: string; retries?: number };
  const { spec } = load<{ spec: { tasks: Task[] } }>(
    "tekton/v1/pipelines/pingcap-build-package-linux.yaml",
  );
  const checkout = spec.tasks.find((task) => task.name === "checkout");
  assertEquals(checkout?.timeout, "10m");
  assertEquals(checkout?.retries, 2);
});

Deno.test("both Git clones abort sustained slow HTTP transfers", () => {
  type Step = { env?: { name: string; value: string }[] };
  const { spec } = load<{
    spec: { stepTemplate?: Step; steps: (Step & { name: string })[] };
  }>("tekton/v1/tasks/pingcap-git-clone.yaml");
  for (const name of ["clone", "clone-external"]) {
    const step = spec.steps.find((step) => step.name === name);
    assert(step, name);
    const env = new Map(
      [...(spec.stepTemplate?.env ?? []), ...(step.env ?? [])].map((v) => [
        v.name,
        v.value,
      ]),
    );
    assertEquals(env.get("GIT_HTTP_LOW_SPEED_LIMIT"), "102400", name);
    assertEquals(env.get("GIT_HTTP_LOW_SPEED_TIME"), "120", name);
  }
});
