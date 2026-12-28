import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { parseAll } from "jsr:@std/yaml@1.0.9";
import {
  type Body,
  evaluate,
  load,
  root,
  type Trigger,
} from "./trigger-test-utils.ts";

const base = "tekton/v1/triggers/";
const dir = base + "triggers/env-gcp/";
type Template = {
  params: { name: string; default?: string }[];
  resourcetemplates: { metadata: { labels?: Record<string, string> } }[];
};
type Route = Trigger & { spec: { template: { spec?: Template } } };

Deno.test("all TiBuild routes label every PipelineRun from the signed build ID", () => {
  const { resources } = load<{ resources: string[] }>(
    dir + "kustomization.yaml",
  );
  const routes = resources.filter((p) =>
    p.startsWith("_/fake-github/") || p === "_/tibuild-refresh.yaml"
  ).flatMap((p) =>
    parseAll(Deno.readTextFileSync(new URL(dir + p, root))) as Route[]
  );
  assert(routes.length > 0);
  for (const { spec } of routes) {
    const overlays = spec.interceptors.at(-1)!.params.find((p) =>
      p.name === "overlays"
    )!.value;
    assert(Array.isArray(overlays));
    const expr = overlays.find((o) => o.key === "tibuildBuildId")!.expression;
    const headers = { "ce-subject": "999" };
    assertEquals(evaluate(expr, { tibuild: { buildId: "42" } }, headers), "42");
    const legacy: Body[] = [{}, { tibuild: {} }, {
      tibuild: { buildId: "42/x" },
    }];
    for (const body of legacy) {
      assertEquals(evaluate(expr, body, headers), "");
    }
    assertEquals(
      spec.bindings?.find((p) => p.name === "tibuild-build-id")?.value,
      "$(extensions.tibuildBuildId)",
    );
    const template = spec.template.spec ?? load<{ spec: Template }>(
      base + "templates/_/" + spec.template.ref + ".yaml",
    ).spec;
    assertEquals(
      template.params.find((p) => p.name === "tibuild-build-id")?.default,
      "",
    );
    assert(template.resourcetemplates.length > 0);
    for (const run of template.resourcetemplates) {
      assertEquals(
        run.metadata.labels?.["tibuild.pingcap.net/build-id"],
        "$(tt.params.tibuild-build-id)",
      );
    }
  }
});
