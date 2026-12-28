import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1.0.11";
import { load, sha } from "./trigger-test-utils.ts";

type Step = {
  name: string;
  script: string;
  args: string[];
  env: { name: string; value: string }[];
};

const sourcePath = "$(workspaces.source.path)/$(params.component)";

Deno.test("both Linux generators receive the checked-out component source path", () => {
  for (const kind of ["binaries-linux", "images"]) {
    const step = load<{ spec: { steps: Step[] } }>(
      `tekton/v1/tasks/pingcap-build-${kind}.yaml`,
    ).spec.steps.find((step) => step.name === "generate")!;
    const env = Object.fromEntries(step.env.map((e) => [e.name, e.value]));
    assertEquals(env.ARTIFACTS_SOURCE_DIR, sourcePath);
    assertEquals(env.GIT_SHA, "$(params.git-sha)");
  }
});

Deno.test("TiCDC master release amd64 image generation fails closed but empty routes still succeed", () => {
  const step = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-build-images.yaml",
  ).spec.steps.find((step) => step.name === "generate")!;
  const tmp = Deno.makeTempDirSync();
  try {
    Deno.mkdirSync(`${tmp}/artifacts/packages/scripts`, { recursive: true });
    const generator =
      `${tmp}/artifacts/packages/scripts/gen-package-images-with-config.sh`;
    const script = step.script.replaceAll("/workspace/", `${tmp}/`)
      .replaceAll("$(step.results.generated.path)", `${tmp}/generated`)
      .replaceAll("$(step.results.commit-title.path)", `${tmp}/commit-title`)
      .replaceAll("$(step.results.commit-time.path)", `${tmp}/commit-time`)
      .replaceAll("$(workspaces.source.path)", `${tmp}/source`)
      .replaceAll("$(params.component)", "ticdc")
      .replaceAll("echo -n ", 'printf "%s" ');
    const run = (exitCode: number, overrides: Record<string, string> = {}) => {
      Deno.writeTextFileSync(generator, `#!/bin/sh\nexit ${exitCode}\n`, {
        mode: 0o700,
      });
      return new Deno.Command("sh", {
        args: [
          "-c",
          "git() { return 0; }\n" + script,
          "generate",
          `${tmp}/pushed`,
        ],
        env: {
          EXPECTED_REVISION: "",
          BINARY_RESULT: `${tmp}/binary-result`,
          COMPONENT: "ticdc",
          OS: "linux",
          ARCH: "amd64",
          PROFILE: "release",
          GIT_REF: "master",
          GIT_SHA: sha,
          VERSION: "v8.5.4",
          REGISTRY: "us-docker.pkg.dev/test-project/hub",
          ARTIFACTS_SOURCE_DIR: `${tmp}/source/ticdc`,
          ...overrides,
        },
        stdout: "piped",
        stderr: "piped",
      }).outputSync();
    };
    assertFalse(run(1).success, "eligible consumer probe error must fail");
    assert(run(0).success, "no images is an intentional success");
    assertEquals(Deno.readTextFileSync(`${tmp}/pushed`), '"{}"');
    const unrelated: Record<string, string>[] = [
      { COMPONENT: "tidb" },
      { GIT_REF: "release-8.5" },
      { ARCH: "arm64" },
      { PROFILE: "nextgen" },
    ];
    for (const overrides of unrelated) {
      assert(run(1, overrides).success, "keep existing unrelated behavior");
    }
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
