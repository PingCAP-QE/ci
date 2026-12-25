import { parse as parseYaml } from "jsr:@std/yaml@1.0.9";
import {
  type CelInput,
  celMethod,
  CelScalar,
  isCelError,
  run,
} from "npm:@bufbuild/cel@0.6.1";
import { strings } from "npm:@bufbuild/cel@0.6.1/ext";

export const root = new URL("../../", import.meta.url);
export const sha = "0123456789abcdef0123456789abcdef01234567";
export const products = [
  "tidb-cse",
  "pd-cse",
  "tidb-operator-cse",
  "cassandra-on-mysql",
  "qdrant-on-tidb",
];
export type Body = Record<string, CelInput>;
export type Header = Record<string, string>;
export interface Trigger {
  metadata?: { labels?: { type?: string } };
  spec: {
    bindings?: { name?: string; value?: string; ref?: string }[];
    interceptors: {
      params: {
        name: string;
        value: string | { key: string; expression: string }[];
      }[];
    }[];
    template: { ref: string };
  };
}

// Fixture for the CI-side ConfigMap substituted by Flux in production. Build
// request bodies and headers never supply these deployment-owned values.
export const registryConfig: Record<string, string> = JSON.parse(
  Deno.readTextFileSync(
    new URL("fixtures/build-scenarios.json", import.meta.url),
  ),
);

export function load<T>(path: string, registries = registryConfig): T {
  const text = Deno.readTextFileSync(new URL(path, root)).replace(
    /\$\{(TIBUILD_REGISTRY_[A-Z]+)\}/g,
    (_, key: string) => registries[key] ?? "",
  );
  return parseYaml(text) as T;
}

// Tekton's CEL interceptor ships the `parseJSON` conversion, which the notify
// filters use to read the META block out of an issue comment.
const parseJSON = celMethod(
  "parseJSON",
  CelScalar.STRING,
  [],
  CelScalar.DYN,
  function (this: string) {
    return JSON.parse(this) as CelInput;
  },
);

export function evaluate(
  expression: string,
  body: Body,
  header: Header = {},
  extensions: Body = {},
) {
  // Tekton canonicalizes HTTP header names and returns an empty string if absent.
  const canonical = celMethod(
    "canonical",
    CelScalar.DYN,
    [CelScalar.STRING],
    CelScalar.STRING,
    (key) => header[key.toLowerCase()] ?? "",
  );
  const value = run(expression, { body, header, extensions }, {
    funcs: [...strings, canonical, parseJSON],
  });
  if (isCelError(value)) throw new Error(`CEL ${expression}: ${value.message}`);
  return value;
}

// Execute the selector-specific admission rule before any Trigger CEL.
const listener: Record<string, { filter: string; scenario: string }> = JSON
  .parse(
    Deno.readTextFileSync(
      new URL("fixtures/tibuild-listener.json", import.meta.url),
    ),
  );

export function matchingBuildGroups(body: Body, header: Header) {
  return Object.keys(listener).filter((type) =>
    evaluate(listener[type].filter, body, header) === true
  );
}

function listenerRoute(trigger: Trigger) {
  const type = trigger.metadata?.labels?.type;
  if (!type?.startsWith("fake-github-") && type !== "tibuild-refresh") return;
  if (!listener[type]) throw Error("Missing TiBuild selector: " + type);
  return listener[type];
}

function listenerExtensions(
  trigger: Trigger,
  body: Body,
  header: Header,
): Body {
  const route = listenerRoute(trigger);
  return route ? { scenario: evaluate(route.scenario, body, header) } : {};
}

export function filter(
  trigger: Trigger,
  body: Body,
  header: Header = {},
): boolean {
  const route = listenerRoute(trigger);
  if (route && evaluate(route.filter, body, header) !== true) return false;
  const extensions = listenerExtensions(trigger, body, header);
  for (const [index, interceptor] of trigger.spec.interceptors.entries()) {
    const param = interceptor.params.find((param) => param.name === "filter");
    if (
      param &&
      evaluate(param.value as string, body, header, extensions) !== true
    ) return false;
    if (index < trigger.spec.interceptors.length - 1) {
      applyOverlays(interceptor, body, header, extensions);
    }
  }
  return true;
}

function applyOverlays(
  interceptor: Trigger["spec"]["interceptors"][number],
  body: Body,
  header: Header,
  extensions: Body,
) {
  const overlays = interceptor.params.find((param) => param.name === "overlays")
    ?.value;
  if (typeof overlays !== "object") return;
  // Each interceptor evaluates against the extensions received from its predecessor.
  const result: Body = {};
  for (const overlay of overlays) {
    result[overlay.key] = evaluate(
      overlay.expression,
      body,
      header,
      extensions,
    );
  }
  Object.assign(extensions, result);
}

// Evaluates one overlay of the last interceptor — the one that carries the
// values a trigger binds (`component`, `resource-config`, `source`, ...).
export function overlay(
  trigger: Trigger,
  key: string,
  body: Body,
  header: Header,
  field = "",
) {
  const expressions =
    trigger.spec.interceptors.slice(-1).flatMap((interceptor) =>
      interceptor.params
    ).find((param) => param.name === "overlays")!.value;
  if (typeof expressions === "string") {
    throw new Error(`trigger ${key}: expected an overlays list`);
  }
  const expression = expressions.find((entry) => entry.key === key)!.expression;
  return evaluate(
    `(${expression})${field ? `["${field}"]` : ""}`,
    body,
    header,
    precedingExtensions(trigger, body, header),
  );
}

export function precedingExtensions(
  trigger: Trigger,
  body: Body,
  header: Header,
): Body {
  const extensions = listenerExtensions(trigger, body, header);
  for (const interceptor of trigger.spec.interceptors.slice(0, -1)) {
    applyOverlays(interceptor, body, header, extensions);
  }
  return extensions;
}

export function payload(repo: string, kind: string): Body {
  const body: Body = {
    repository: {
      name: repo.split("/")[1],
      full_name: repo,
      clone_url: `https://github.com/${repo}.git`,
    },
    ref: "refs/heads/feature/test",
    after: sha,
    deleted: false,
  };
  if (kind === "tag-create") {
    body.ref = "v1.2.3-alpha.0";
    body.ref_type = "tag";
  }
  if (kind === "pr") {
    body.action = "opened";
    body.pull_request = { number: 42n, head: { sha }, base: { ref: "main" } };
  }
  return body;
}

// Manual requests must carry explicit scenario metadata. Keep payload() bare
// for native GitHub events and missing-metadata rejection tests.
export function manualPayload(
  repo: string,
  kind: string,
  scenario: string,
): Body {
  return { ...payload(repo, kind), tibuild: { scenario } };
}

export function manualEventType(kind: string): string {
  const action: Record<string, string> = {
    "branch-push": "push",
    pr: "pull_request",
    "tag-create": "create",
  };
  if (!action[kind]) throw new Error("Unknown build kind: " + kind);
  return "net.pingcap.tibuild.devbuild." + action[kind];
}
