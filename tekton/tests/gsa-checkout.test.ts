import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { parse } from "jsr:@std/yaml@1.0.9";
import { join } from "jsr:@std/path@^1.1.1";

const root = new URL("../../", import.meta.url);
const sha = "0123456789abcdef0123456789abcdef01234567";
const tree = "abcdef0123456789abcdef0123456789abcdef01";
const token = "test-only-not-a-real-credential";
const load = (name: string): any =>
  parse(Deno.readTextFileSync(new URL(`tekton/v1/${name}.yaml`, root)));

async function checkout(overrides: Record<string, string> = {}) {
  const tmp = Deno.makeTempDirSync();
  try {
    const output = join(tmp, "source");
    Deno.mkdirSync(output);
    Deno.writeTextFileSync(join(tmp, "token"), token);
    Deno.writeTextFileSync(
      join(tmp, "git"),
      `#!/bin/sh
set -eu
while [ "$1" = -c ]; do shift 2; done
case "$1" in
  init) mkdir -p "$3" ;;
  fetch)
    test "$GIT_CONFIG_GLOBAL" = /dev/null
    test "$GIT_CONFIG_NOSYSTEM" = 1
    test "$("$GIT_ASKPASS" Username)" = ti-security-bot
    test "$("$GIT_ASKPASS" Password)" = "$(cat "$GSA_TOKEN_PATH")"
    printf '%s\\n' "$*" > "$AUDIT"
    ;;
  rev-parse)
    case "$2" in HEAD) printf '%s\\n' "$FAKE_HEAD" ;; *) printf '%s\\n' '${tree}' ;; esac ;;
  log) echo 1234567890 ;;
esac
`,
    );
    Deno.chmodSync(join(tmp, "git"), 0o700);
    const task = load("tasks/pingcap-git-clone");
    let script = task.spec.steps.find((s: any) => s.name === "clone").script;
    script = script.replaceAll(
      /\$\(results\.([a-z-]+)\.path\)/g,
      (_: string, key: string) => join(tmp, key),
    );
    const env = {
      PATH: `${tmp}:${Deno.env.get("PATH")}`,
      BUILD_SCENARIO: "gsa",
      EXPECTED_TREE: tree,
      GSA_TOKEN_BOUND: "true",
      GSA_TOKEN_PATH: join(tmp, "token"),
      FETCH_EXTERNAL: "false",
      PARAM_DELETE_EXISTING: "true",
      PARAM_GIT_INSTEAD_OF: "",
      PARAM_SSL_VERIFY: "true",
      PARAM_REVISION: sha,
      PARAM_URL: "https://github.com/example/private-fork.git",
      PARAM_SUBDIRECTORY: "tidb",
      WORKSPACE_OUTPUT_PATH: output,
      FAKE_HEAD: sha,
      AUDIT: join(tmp, "audit"),
      ...overrides,
    };
    const result = await new Deno.Command("sh", { args: ["-c", script], env })
      .output();
    const text = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    assert(!text.includes(token), "credential must never reach process logs");
    const read = (key: string) => {
      try {
        return Deno.readTextFileSync(join(tmp, key));
      } catch {
        return "";
      }
    };
    return {
      code: result.code,
      commit: read("commit"),
      tree: read("tree"),
      mode: read("git-auth-mode"),
      audit: read("audit"),
    };
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
}

Deno.test("GSA checkout authenticates only through the source bot and pins commit/tree", async () => {
  const result = await checkout();
  assertEquals(result.code, 0);
  assertEquals(result.commit, sha);
  assertEquals(result.tree, tree);
  assertEquals(result.mode, "gsa-bot");
  assertEquals(result.audit.trim(), `fetch --tags origin ${sha}`);
});

Deno.test("GSA checkout rejects an unexpected HEAD after fetching", async () => {
  const result = await checkout({ FAKE_HEAD: "f".repeat(40) });
  assert(result.code !== 0);
  assertEquals(result.commit, "");
});

Deno.test("GSA checkout rejects unsafe inputs before contacting git", async () => {
  const cases: Record<string, string>[] = [
    { EXPECTED_TREE: "invalid" },
    { PARAM_REVISION: "main" },
    { PARAM_URL: "https://github.com.evil.test/o/r" },
    { PARAM_URL: "https://credential@github.com/o/r" },
    { PARAM_SUBDIRECTORY: "../escape" },
    { GSA_TOKEN_BOUND: "false" },
    { FETCH_EXTERNAL: "true" },
    { PARAM_GIT_INSTEAD_OF: "https://github.com => https://mirror" },
    { PARAM_DELETE_EXISTING: "false" },
  ];
  for (const input of cases) {
    const result = await checkout(input);
    assert(result.code !== 0, JSON.stringify(input));
    assertEquals(result.audit, "");
  }
});

Deno.test("source bot workspace is only bound to checkout and GSA deliveries are skipped", () => {
  const pipeline = load("pipelines/pingcap-build-package-linux");
  const bound = pipeline.spec.tasks.filter((t: any) =>
    t.workspaces?.some((w: any) => w.workspace === "gsa-source-token")
  );
  assertEquals(bound.map((t: any) => t.name), ["checkout"]);
  for (const name of ["deliver-binaries", "deliver-images"]) {
    const task = pipeline.spec.tasks.find((t: any) => t.name === name);
    assert(
      task.when.some((w: any) =>
        w.input === "$(params.scenario)" && w.operator === "notin" &&
        w.values.includes("gsa")
      ),
    );
  }
});

Deno.test("GSA version is unique per request and never reuses a release tag", async () => {
  const tmp = Deno.makeTempDirSync();
  try {
    Deno.writeTextFileSync(
      join(tmp, "git"),
      `#!/bin/sh\ncase "$1" in rev-parse) echo '${sha}' ;; describe) echo v8.5.6-20260928-0123456 ;; esac\n`,
    );
    Deno.chmodSync(join(tmp, "git"), 0o700);
    const task = load("tasks/pingcap-get-set-release-version");
    const script = task.spec.steps.find((s: any) =>
      s.name === "cleanup-tags"
    ).script;
    for (const id of ["g1234567", "g7654321"]) {
      const out = join(tmp, id);
      const result = await new Deno.Command("sh", {
        args: ["-c", script, "sh", "tidb", out],
        env: {
          PATH: `${tmp}:${Deno.env.get("PATH")}`,
          BUILD_SCENARIO: "gsa",
          GSA_REQUEST_ID: id,
        },
      }).output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
      assertEquals(Deno.readTextFileSync(out), `v8.5.6-gsa.${id}.g${sha}`);
    }
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("GSA pipeline fails before checkout for public delivery or unsupported overrides", async () => {
  const task = load("pipelines/pingcap-build-package-linux").spec.tasks.find((
    t: any,
  ) => t.name === "resolve-build-scenario");
  const script = task.taskSpec.steps[0].script;
  const valid = {
    REVISION: sha,
    REQUEST_ID: "g1234567",
    BUILD_SCENARIO: "gsa",
    REGISTRY: "",
    EXPECTED_TREE: tree,
    REQUEST_EXPIRES: String(Math.floor(Date.now() / 1000) + 600),
    PUBLISHER: "",
    IMAGE_PUBLISHER: "",
    COMPONENT: "tidb",
    PLATFORM: "linux/amd64",
    FETCH_EXTERNAL: "false",
    AUTH_APP: "false",
    FALLBACK: "",
    BUILDER: "",
  };
  const cases: Record<string, string>[] = [
    { REGISTRY: "us-docker.pkg.dev/pingcap-testing-account/hub" },
    { PUBLISHER: "https://publisher" },
    { IMAGE_PUBLISHER: "https://publisher" },
    { COMPONENT: "pd" },
    { PLATFORM: "linux/arm64" },
    { FETCH_EXTERNAL: "true" },
    { AUTH_APP: "true" },
    { FALLBACK: "/some/pat" },
    { BUILDER: "unreviewed:latest" },
    { REVISION: "main" },
    { REQUEST_ID: "" },
    { EXPECTED_TREE: "invalid" },
    { REQUEST_EXPIRES: "0" },
    { REQUEST_EXPIRES: String(Math.floor(Date.now() / 1000) - 1) },
    { REQUEST_EXPIRES: String(Math.floor(Date.now() / 1000) + 3600) },
  ];
  const tmp = Deno.makeTempDirSync();
  try {
    const registryFile = join(tmp, "TIBUILD_REGISTRY_GSA");
    const configured = "europe-docker.pkg.dev/build-project/private-artifacts";
    Deno.writeTextFileSync(registryFile, configured);
    const output = join(tmp, "resolved-registry");
    for (const overrides of [{}, ...cases]) {
      const result = await new Deno.Command("sh", {
        args: ["-c", script.replaceAll("$(results.registry.path)", output)],
        env: { ...valid, SCENARIO_CONFIG_DIR: tmp, ...overrides },
      }).output();
      if (Object.keys(overrides).length === 0) {
        assertEquals(Deno.readTextFileSync(output), configured);
      }
      assertEquals(
        result.success,
        Object.keys(overrides).length === 0,
        JSON.stringify(overrides),
      );
    }
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("CI resolves default scene destinations and preserves legacy formal callers", async () => {
  const pipeline = load("pipelines/pingcap-build-package-linux");
  assertEquals(
    pipeline.spec.params.find((p: any) => p.name === "scenario").default,
    "dev",
  );
  const task = pipeline.spec.tasks.find((t: any) =>
    t.name === "resolve-build-scenario"
  );
  const tmp = Deno.makeTempDirSync();
  try {
    const output = join(tmp, "registry");
    const script = task.taskSpec.steps[0].script.replaceAll(
      "$(results.registry.path)",
      output,
    );
    for (const scenario of ["dev", "hotfix"]) {
      const configured =
        `europe-docker.pkg.dev/ci-project/${scenario}-configured`;
      const path = join(tmp, `TIBUILD_REGISTRY_${scenario.toUpperCase()}`);
      Deno.writeTextFileSync(path, configured);
      const run = async (registry = "") =>
        await new Deno.Command("sh", {
          args: ["-c", script],
          env: {
            BUILD_SCENARIO: scenario,
            REGISTRY: registry,
            SCENARIO_CONFIG_DIR: tmp,
          },
        }).output();
      assert((await run()).success);
      assertEquals(Deno.readTextFileSync(output), configured);
      Deno.removeSync(path);
      assert(
        !(await run()).success,
        "missing mapping must fail without hardcoded defaults",
      );
      const legacy = "hub.example/formal-release";
      assert((await run(legacy)).success);
      assertEquals(Deno.readTextFileSync(output), legacy);
    }
    for (const name of ["build-binaries", "build-images"]) {
      const consumer = pipeline.spec.tasks.find((t: any) => t.name === name);
      assertEquals(
        consumer.params.find((p: any) => p.name === "registry").value,
        "$(tasks.resolve-build-scenario.results.registry)",
      );
    }
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
