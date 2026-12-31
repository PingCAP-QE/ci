// Extract only the EventListener routing inputs used by offline Trigger tests.
// The first interceptor verifies the HMAC in the cluster, outside this CEL test.
import { parseAll } from "jsr:@std/yaml@1.0.9";

interface Group {
  interceptors: {
    ref: { name: string };
    params: { name: string; value: unknown }[];
  }[];
  triggerSelector: { labelSelector: { matchLabels: { type: string } } };
}

if (import.meta.main) {
  const [source, mode] = Deno.args;
  const docs = parseAll(Deno.readTextFileSync(source)) as {
    kind: string;
    metadata: { name: string };
    spec: { triggerGroups: Group[] };
  }[];
  const listeners = docs.filter((doc) =>
    doc?.kind === "EventListener" && doc.metadata.name === "tibuild"
  );
  if (listeners.length !== 1) throw Error("Expected one tibuild listener");
  const routes: Record<string, { filter: string; scenario: string }> = {};
  for (const group of listeners[0].spec.triggerGroups) {
    const type = group.triggerSelector.labelSelector.matchLabels.type;
    const [signature, cel] = group.interceptors;
    if (
      !type || routes[type] || signature.ref.name !== "github" ||
      cel.ref.name !== "cel" || group.interceptors.length !== 2
    ) {
      throw Error("Invalid TiBuild group: " + type);
    }
    const params = Object.fromEntries(cel.params.map((p) => [p.name, p.value]));
    const overlays = params.overlays as { key: string; expression: string }[];
    const scenario = overlays.find((o) => o.key === "scenario")?.expression;
    if (typeof params.filter !== "string" || !scenario) throw Error(type);
    routes[type] = { filter: params.filter, scenario };
  }
  const fixture = new URL("fixtures/tibuild-listener.json", import.meta.url);
  const json = JSON.stringify(routes, null, 2) + "\n";
  if (mode === "--write") Deno.writeTextFileSync(fixture, json);
  else if (Deno.readTextFileSync(fixture) !== json) {
    throw Error(
      "TiBuild listener changed. Review the diff and regenerate with --write.",
    );
  }
}
