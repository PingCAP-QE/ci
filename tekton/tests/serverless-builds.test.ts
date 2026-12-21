import {
  assert,
  assertEquals,
  assertFalse,
  assertMatch,
} from "jsr:@std/assert@1.0.11";
import { expandGlobSync } from "jsr:@std/fs@1.0.19/expand-glob";
import {
  type Body,
  evaluate,
  filter,
  type Header,
  load,
  overlay,
  payload,
  precedingExtensions,
  products,
  root,
  sha,
  type Trigger,
} from "./trigger-test-utils.ts";

type Param = { name: string; value: string };
type Step = {
  name: string;
  script: string;
  command: string[];
  args: string[];
  env?: { name: string; value?: string }[];
  when?: { input: string; operator: string; values: string[] }[];
};

function command(
  cmd: string,
  args: string[],
  options: Deno.CommandOptions = {},
) {
  const result = new Deno.Command(cmd, {
    ...options,
    args,
    stdout: "piped",
    stderr: "piped",
  }).outputSync();
  assert(result.success, `${cmd}: ${new TextDecoder().decode(result.stderr)}`);
  return new TextDecoder().decode(result.stdout);
}

function optionalText(path: string) {
  try {
    return Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

// The build step receives its request-derived values through env:, so a test
// that executes the step script must provide the same environment instead of
// substituting $(params.*) inside the script body.
function stepEnv(step: Step, values: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const entry of step.env ?? []) {
    if (!entry.value) continue;
    let value = entry.value;
    for (const [from, to] of Object.entries(values)) {
      value = value.replaceAll(from, to);
    }
    env[entry.name] = value;
  }
  return env;
}

Deno.test("Serverless keeps raw Git versions and the legacy version CLI", async (t) => {
  const task = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-get-set-release-version.yaml",
  );
  const cleanup = task.spec.steps.find((step) => step.name === "cleanup-tags")!;
  const compute = task.spec.steps.find((step) =>
    step.name === "compute-version"
  )!;
  assert(cleanup?.script);
  // The version CLI runs from the release pipeline's credential scope, so it is
  // pinned to a commit rather than resolved from a branch at run time.
  assertMatch(
    compute.command.join(" "),
    /^deno run --allow-read --allow-write https:\/\/cdn\.jsdelivr\.net\/gh\/PingCAP-QE\/ci@[0-9a-f]{40}\/scripts\/flow\/build\/versioning-strategy\.ts$/,
  );
  assertEquals(
    compute.args.join(" "),
    "--git_version_file=/workspace/raw-version.txt --contain_branches_file=/workspace/branches.txt --git_ref=$(params.git-ref) --save_build_git_tag_file=/workspace/new-tag --save_release_version_file=/workspace/release-version.txt",
  );
  assertEquals(compute.when, [{
    input: "$(params.component)",
    operator: "notin",
    values: products,
  }, {
    input: "$(params.version-override)",
    operator: "in",
    values: [""],
  }]);

  type Case = {
    product: string;
    branch: string;
    baseline: string;
    ref: string;
    remote?: string;
    commit?: boolean;
    version: string;
    tag?: string;
  };
  const cases: Case[] = [];
  for (
    const [product, branch, baseline] of [
      ["tidb-cse", "main-8.5-keyspace", "v8.5.3-alpha.0"],
      ["pd-cse", "release-8.5-keyspace", "v8.5.0-alpha.0"],
      ["tidb-operator-cse", "serverless-on-release-1.4", "v1.4.0-alpha.0"],
      ["cassandra-on-mysql", "master", "v0.1.0-alpha.0"],
      ["qdrant-on-tidb", "main", "v1.3.4-alpha.0"],
    ]
  ) {
    cases.push({ product, branch, baseline, ref: baseline, version: baseline });
    cases.push({
      product,
      branch,
      baseline,
      ref: branch,
      version: "raw",
      commit: true,
    });
  }
  for (const date of ["20260206", "202603", "202604", "202605", "202607"]) {
    const branch = `release-8.5-keyspace-${date}`;
    cases.push({
      product: "tidb-cse",
      branch,
      baseline: `v8.5.3-alpha.${date}`,
      ref: branch,
      version: "raw",
      commit: true,
    });
  }
  cases.push(
    {
      product: "tidb-cse",
      branch: "validation",
      baseline: "v8.5.3-alpha.0",
      ref: "pull/42",
      remote: "release-8.5-keyspace-202603",
      version: "raw",
      commit: true,
    },
    {
      product: "tidb-cse",
      branch: "main-8.5-keyspace",
      baseline: "v8.5.3-rc.1",
      ref: "v8.5.3-rc.1",
      version: "v8.5.3-rc.1",
    },
    {
      product: "tidb",
      branch: "main-8.5-keyspace",
      baseline: "v8.5.3-alpha.0",
      ref: "main-8.5-keyspace",
      version: "raw",
      commit: true,
    },
    {
      product: "tidb",
      branch: "release-8.5",
      baseline: "v8.5.3-alpha.0",
      ref: "v8.5.3-alpha.0",
      version: "v8.5.3-pre",
      tag: "v8.5.3",
    },
  );
  for (const tc of cases) {
    await t.step(`${tc.product}/${tc.ref}`, () => {
      const tmp = Deno.makeTempDirSync();
      try {
        const dir = `${tmp}/repo`, output = `${tmp}/output`;
        Deno.mkdirSync(dir);
        Deno.mkdirSync(output);
        const env = {
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        };
        const git = (...args: string[]) =>
          command("git", [
            "-c",
            "user.name=Version Test",
            "-c",
            "user.email=version@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "tag.gpgsign=false",
            ...args,
          ], { cwd: dir, env });
        git("init", `--initial-branch=${tc.branch}`);
        git("commit", "--allow-empty", "-m", "baseline");
        git("tag", "-a", tc.baseline, "-m", "baseline");
        if (tc.commit) git("commit", "--allow-empty", "-m", "next");
        if (tc.remote) {
          git("update-ref", `refs/remotes/origin/${tc.remote}`, "HEAD");
        }
        const args = cleanup.args.map((arg) =>
          arg.replaceAll("$(params.component)", tc.product).replaceAll(
            "/workspace/release-version.txt",
            `${output}/release-version.txt`,
          )
        );
        command("sh", [
          "-c",
          cleanup.script.replaceAll("/workspace/", `${output}/`),
          "version-task",
          ...args,
        ], { cwd: dir, env });
        const branches = optionalText(`${output}/branches.txt`);
        if (tc.product !== "tidb") {
          assertEquals(
            branches,
            undefined,
            "Serverless must not classify branches",
          );
        } else {
          if (tc.branch === "main-8.5-keyspace") {
            assert(branches?.includes(tc.branch));
          }
          command(Deno.execPath(), [
            "run",
            "--allow-read",
            "--allow-write",
            new URL("scripts/flow/build/versioning-strategy.ts", root).pathname,
            `--git_version_file=${output}/raw-version.txt`,
            `--contain_branches_file=${output}/branches.txt`,
            `--save_build_git_tag_file=${output}/new-tag`,
            `--save_release_version_file=${output}/release-version.txt`,
          ]);
        }
        const want = tc.version === "raw"
          ? Deno.readTextFileSync(`${output}/raw-version.txt`).trim()
          : tc.version;
        assertEquals(
          Deno.readTextFileSync(`${output}/release-version.txt`),
          want,
        );
        assertEquals(optionalText(`${output}/version`), undefined);
        const validate = task.spec.steps.find((step) =>
          step.name === "validate-version"
        )!;
        const script = `${output}/validate.ts`;
        Deno.writeTextFileSync(script, validate.script);
        command(Deno.execPath(), [
          "run",
          "--allow-read",
          "--allow-write",
          script,
          ...validate.args.map((arg) =>
            arg.replaceAll("$(params.component)", tc.product)
              .replaceAll("$(params.git-ref)", tc.ref)
              .replaceAll("$(params.version-override)", "")
              .replaceAll("$(results.version.path)", `${output}/version`)
              .replaceAll("/workspace/", `${output}/`)
          ),
        ]);
        assertEquals(Deno.readTextFileSync(`${output}/version`), want);
        assertEquals(optionalText(`${output}/new-tag`), tc.tag);
      } finally {
        Deno.removeSync(tmp, { recursive: true });
      }
    });
  }
});

Deno.test("release version validation rejects non-SemVer before publishing results", async (t) => {
  const task = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-get-set-release-version.yaml",
  );
  const validate = task.spec.steps.find((step) =>
    step.name === "validate-version"
  )!;
  assert(
    task.spec.steps.indexOf(validate) >
      task.spec.steps.findIndex((step) => step.name === "compute-version"),
  );
  assert(
    task.spec.steps.indexOf(validate) <
      task.spec.steps.findIndex((step) => step.name === "apply-tags"),
  );
  for (
    const [version, valid] of [
      ["044c984", false],
      ["", false],
      ["release-8.5", false],
      ["v1.2.3-01", false],
      ["v01.2.3", false],
      ["v1.2.3\nv2.0.0", false],
      ["1.2.3", true],
      ["v0.1.0-alpha.0", true],
      ["v8.5.3-alpha.0-12-g044c984", true],
      ["v8.5.3-20261215-044c984", true],
      ["v8.5.3+build.01", true],
    ] as const
  ) {
    await t.step(JSON.stringify(version), () => {
      const tmp = Deno.makeTempDirSync();
      try {
        const script = `${tmp}/validate.ts`;
        Deno.writeTextFileSync(script, validate.script);
        Deno.writeTextFileSync(`${tmp}/release-version.txt`, version);
        const result = new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            "--allow-read",
            "--allow-write",
            script,
            ...validate.args.map((arg) =>
              arg.replaceAll("$(params.component)", "cassandra-on-mysql")
                .replaceAll("$(params.git-ref)", "044c984")
                .replaceAll("$(params.version-override)", "")
                .replaceAll("$(results.version.path)", `${tmp}/result`)
                .replaceAll("/workspace/", `${tmp}/`)
            ),
          ],
          stdout: "piped",
          stderr: "piped",
        }).outputSync();
        const error = new TextDecoder().decode(result.stderr);
        assertEquals(result.success, valid, error);
        assertEquals(
          optionalText(`${tmp}/result`),
          valid ? version : undefined,
        );
        if (!valid) {
          assert(error.includes("Invalid release version"), error);
          assert(error.includes(JSON.stringify(version)), error);
          assert(error.includes("cassandra-on-mysql"), error);
          assert(error.includes("044c984"), error);
          assert(error.includes("expected SemVer"), error);
        }
      } finally {
        Deno.removeSync(tmp, { recursive: true });
      }
    });
  }
});

Deno.test("GSA version override skips Git derivation and enforces the image tag limit", async (t) => {
  const task = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-get-set-release-version.yaml",
  );
  const compute = task.spec.steps.find((step) =>
    step.name === "compute-version"
  )!;
  const validate = task.spec.steps.find((step) =>
    step.name === "validate-version"
  )!;
  assertEquals(compute.when, [{
    input: "$(params.component)",
    operator: "notin",
    values: products,
  }, {
    input: "$(params.version-override)",
    operator: "in",
    values: [""],
  }]);

  for (
    const [name, versionOverride, valid] of [
      ["hotfix format", "v8.5.6-20261216-b0ff608", true],
      ["over 64 characters", "v8.5.6-" + "a".repeat(58), false],
    ] as const
  ) {
    await t.step(name, () => {
      const tmp = Deno.makeTempDirSync();
      try {
        const script = `${tmp}/validate.ts`;
        Deno.writeTextFileSync(script, validate.script);
        Deno.writeTextFileSync(`${tmp}/release-version.txt`, "v9.9.9");
        const result = new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            "--allow-read",
            "--allow-write",
            script,
            ...validate.args.map((arg) =>
              arg.replaceAll("$(params.component)", "tidb")
                .replaceAll("$(params.git-ref)", "release-8.5")
                .replaceAll("$(params.version-override)", versionOverride)
                .replaceAll("$(results.version.path)", `${tmp}/result`)
                .replaceAll("/workspace/", `${tmp}/`)
            ),
          ],
          stdout: "piped",
          stderr: "piped",
        }).outputSync();
        const error = new TextDecoder().decode(result.stderr);
        assertEquals(result.success, valid, error);
        assertEquals(
          optionalText(`${tmp}/result`),
          valid ? versionOverride : undefined,
        );
      } finally {
        Deno.removeSync(tmp, { recursive: true });
      }
    });
  }
});

Deno.test("private dependency credentials stay in the mounted helper", () => {
  const task = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-build-binaries-linux.yaml",
  );
  const build = task.spec.steps.find((step) => step.name === "build")!;
  let script = build.script.split(
    'script="/workspace/build-package-artifacts.sh"',
  )[0];
  assert(script);
  const tmp = Deno.makeTempDirSync();
  try {
    const credentials = `${tmp}/credentials`;
    Deno.mkdirSync(credentials, { mode: 0o700 });
    Deno.writeTextFileSync(`${credentials}/username`, "test-user", {
      mode: 0o600,
    });
    Deno.writeTextFileSync(`${credentials}/password`, "test-password", {
      mode: 0o600,
    });
    for (
      const [from, to] of [
        ["$(workspaces.git-credentials.path)", credentials],
        ["/workspace/serverless-git-credential", `${tmp}/git-credential`],
      ]
    ) script = script.replaceAll(from, to);
    // This test covers the rollback path: git-auth-app=false keeps using the
    // PAT workspace.
    const env = {
      ...stepEnv(build, {
        "$(params.git-ref)": "feature/test",
        "$(params.git-auth-app)": "false",
        "$(params.git-auth-home)": `${tmp}/app-home`,
        "$(workspaces.git-credentials.path)": credentials,
      }),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const legacy = script.replaceAll(
      "$(workspaces.git-credentials.bound)",
      "false",
    );
    const legacyHome = `${tmp}/legacy`;
    Deno.mkdirSync(legacyHome);
    command("sh", ["-c", legacy], {
      env: {
        ...env,
        HOME: legacyHome,
        GIT_CONFIG_GLOBAL: `${legacyHome}/.gitconfig`,
      },
    });
    assertEquals(optionalText(`${legacyHome}/.gitconfig`), undefined);
    script = script.replaceAll("$(workspaces.git-credentials.bound)", "true");
    script +=
      "printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill\n";
    const runEnv = {
      ...env,
      HOME: tmp,
      GIT_CONFIG_GLOBAL: `${tmp}/.gitconfig`,
    };
    const output = command("sh", ["-c", script], { env: runEnv });
    assert(output.includes("username=test-user\n"));
    assert(output.includes("password=test-password\n"));
    assertFalse(
      Deno.readTextFileSync(`${tmp}/.gitconfig`).includes("test-password"),
    );
    for (
      const remote of [
        "git@github.com:tidbcloud/private.git",
        "ssh://git@github.com/tidbcloud/private.git",
      ]
    ) {
      assertEquals(
        command("git", ["ls-remote", "--get-url", remote], { env: runEnv })
          .trim(),
        "https://github.com/tidbcloud/private.git",
      );
    }
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("git-auth-app installs the broker helper instead of the PAT workspace", () => {
  const task = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-build-binaries-linux.yaml",
  );
  const build = task.spec.steps.find((step) => step.name === "build")!;
  let script = build.script.split(
    'script="/workspace/build-package-artifacts.sh"',
  )[0];
  assert(script);
  const tmp = Deno.makeTempDirSync();
  try {
    const credentials = `${tmp}/credentials`;
    Deno.mkdirSync(credentials, { mode: 0o700 });
    Deno.writeTextFileSync(`${credentials}/username`, "test-user", {
      mode: 0o600,
    });
    Deno.writeTextFileSync(`${credentials}/password`, "test-password", {
      mode: 0o600,
    });
    // Simulate what the setup-git-auth step leaves in the shared home.
    const sharedHome = `${tmp}/shared-home`;
    Deno.mkdirSync(`${sharedHome}/.git-auth`, { recursive: true });
    const marker =
      `[credential "https://github.com"]\n\thelper =\n\thelper = ${sharedHome}/.git-auth/bin/git-credential\n`;
    Deno.writeTextFileSync(
      `${sharedHome}/.git-auth/gitconfig.fragment`,
      marker,
    );
    for (
      const [from, to] of [
        ["$(workspaces.git-credentials.path)", credentials],
        // The workspace stays bound in the rollback templates: app mode must
        // ignore it.
        ["$(workspaces.git-credentials.bound)", "true"],
      ]
    ) script = script.replaceAll(from, to);

    const home = `${tmp}/builder-home`;
    Deno.mkdirSync(home);
    command("sh", ["-c", script], {
      env: {
        ...stepEnv(build, {
          "$(params.git-ref)": "feature/test",
          "$(params.git-auth-app)": "true",
          "$(params.git-auth-home)": sharedHome,
          "$(workspaces.git-credentials.path)": credentials,
        }),
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    const gitconfig = Deno.readTextFileSync(`${home}/.gitconfig`);
    assert(
      gitconfig.includes(`${sharedHome}/.git-auth/bin/git-credential`),
      gitconfig,
    );
    assertFalse(gitconfig.includes("test-password"));
    // The PAT helper script must not be generated in app mode.
    assertFalse(
      (() => {
        try {
          Deno.statSync(`${tmp}/git-credential`);
          return true;
        } catch {
          return false;
        }
      })(),
    );
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("components without binary or image configuration keep the empty-result skip", () => {
  for (const kind of ["binaries-linux", "images"]) {
    const task = load<{ spec: { steps: Step[] } }>(
      `tekton/v1/tasks/pingcap-build-${kind}.yaml`,
    );
    const step = task.spec.steps.find((step) => step.name === "generate")!;
    const tmp = Deno.makeTempDirSync();
    try {
      Deno.mkdirSync(`${tmp}/artifacts/packages/scripts`, { recursive: true });
      const generator = kind === "images"
        ? "gen-package-images-with-config.sh"
        : "gen-package-artifacts-with-config.sh";
      Deno.writeTextFileSync(
        `${tmp}/artifacts/packages/scripts/${generator}`,
        "#!/bin/sh\nexit 0\n",
        { mode: 0o700 },
      );
      const script = step.script.replaceAll("/workspace/", `${tmp}/`)
        .replaceAll("$(step.results.generated.path)", `${tmp}/generated`)
        .replaceAll("$(step.results.commit-title.path)", `${tmp}/commit-title`)
        .replaceAll("$(step.results.commit-time.path)", `${tmp}/commit-time`)
        .replaceAll("$(workspaces.source.path)", `${tmp}/source`)
        .replaceAll(/\$\(params\.[^)]+\)/g, "test")
        // macOS /bin/sh prints -n literally; use the portable equivalent in this fixture.
        .replaceAll("echo -n ", 'printf "%s" ');
      // No network checkout: the fixture provides a generator with no matching output.
      command("sh", [
        "-c",
        'git() { if [ "$1" = -C ] && [ "$3" = rev-parse ]; then echo "$HEAD_SHA"; fi; }\n' +
        script,
        "generate-task",
        ...step.args.map((arg) =>
          arg.replace("$(results.artifacts-revision.path)", `${tmp}/revision`)
            .replace("$(results.pushed.path)", `${tmp}/pushed`)
        ),
      ], {
        env: {
          ...stepEnv(step, {}),
          HEAD_SHA: sha,
          EXPECTED_REVISION: "",
          BINARY_RESULT: tmp + "/binary-result",
        },
      });
      assertEquals(Deno.readTextFileSync(`${tmp}/generated`), "false");
      if (kind === "images") {
        assertEquals(Deno.readTextFileSync(`${tmp}/pushed`), '"{}"');
      } else {
        assertEquals(Deno.readTextFileSync(`${tmp}/revision`), sha);
      }
      // The image task also resolves commit metadata; without a resolvable
      // commit both results stay empty, which turns into "omit the label".
      if (kind === "images") {
        assertEquals(Deno.readTextFileSync(`${tmp}/commit-title`), "");
        assertEquals(Deno.readTextFileSync(`${tmp}/commit-time`), "");
      }
    } finally {
      Deno.removeSync(tmp, { recursive: true });
    }
  }
});

// The step that builds images runs inside the kaniko executor image, which
// ships no git, so the generate step resolves the commit metadata and hands it
// to the build step through results and environment variables.
Deno.test("image builds resolve the commit metadata where git is available", () => {
  const task = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-build-images.yaml",
  );
  const generate = task.spec.steps.find((step) => step.name === "generate")!;
  const build = task.spec.steps.find(
    (step) => step.name === "build-and-publish",
  )!;

  const buildEnv = Object.fromEntries(
    (build.env ?? []).map((entry) => [entry.name, entry.value ?? ""]),
  );
  assertEquals(buildEnv.COMMIT_TITLE, "$(steps.generate.results.commit-title)");
  assertEquals(buildEnv.COMMIT_TIME, "$(steps.generate.results.commit-time)");

  const tmp = Deno.makeTempDirSync();
  try {
    Deno.mkdirSync(`${tmp}/artifacts/packages/scripts`, { recursive: true });
    Deno.writeTextFileSync(
      `${tmp}/artifacts/packages/scripts/gen-package-images-with-config.sh`,
      "#!/bin/sh\nexit 0\n",
      { mode: 0o700 },
    );
    const script = generate.script.replaceAll("/workspace/", `${tmp}/`)
      .replaceAll("$(step.results.generated.path)", `${tmp}/generated`)
      .replaceAll("$(step.results.commit-title.path)", `${tmp}/commit-title`)
      .replaceAll("$(step.results.commit-time.path)", `${tmp}/commit-time`)
      .replaceAll("$(workspaces.source.path)", `${tmp}/source`)
      .replaceAll(/\$\(params\.[^)]+\)/g, "test")
      // macOS /bin/sh prints -n literally; use the portable equivalent in this fixture.
      .replaceAll("echo -n ", 'printf "%s" ');
    // Stand in for the checked-out repository. The title keeps its inner
    // spaces; the surrounding whitespace is what the step must trim.
    const gitStub = `git() {
  for arg in "$@"; do
    case "$arg" in
      --pretty=%s) printf '%s\\n' '  tests,cloud_worker: keep   worker configs  '; return 0 ;;
      --pretty=%cI) printf '%s\\n' '2026-11-09T11:13:02Z'; return 0 ;;
    esac
  done
  return 0
}
`;
    command("sh", ["-c", gitStub + script, "generate-task", `${tmp}/pushed`], {
      env: {
        BINARY_RESULT: tmp + "/binary-result",
        EXPECTED_REVISION: "",
      },
    });
    assertEquals(
      Deno.readTextFileSync(`${tmp}/commit-title`),
      "tests,cloud_worker: keep   worker configs",
    );
    assertEquals(
      Deno.readTextFileSync(`${tmp}/commit-time`),
      "2026-11-09T11:13:02Z",
    );
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

const routeDirectory = "tekton/v1/triggers/triggers/env-gcp/_/fake-github/";
const cseRepositories = ["tidbcloud/cloud-storage-engine", "pingcap/ticse"];

Deno.test("shared Devbuild routes pin product/revision and select one platform run", async (t) => {
  const routes = [
    ...expandGlobSync(`${routeDirectory}*.yaml`, { root: root.pathname }),
  ]
    .map((entry) => ({
      path: entry.path,
      trigger: load<Trigger & { metadata: { labels: { type: string } } }>(
        entry.path,
      ),
    }));
  for (const product of products) {
    for (
      const [kind, event] of Object.entries({
        "branch-push": "push",
        "tag-create": "create",
        pr: "pull_request",
        commit: "push",
      })
    ) {
      for (const arch of ["amd64", "arm64"]) {
        await t.step(`${product}/${kind}/${arch}`, () => {
          const routeKind = kind === "commit" ? "branch-push" : kind;
          // Devbuild accepts only the allow-listed upstream repositories;
          // a renamed/arbitrary fork must not be selectable.
          const repo = `tidbcloud/${product}`;
          const body = payload(repo, routeKind);
          if (kind === "commit") body.ref = sha;
          // The tag name need not be a formal release version for Devbuild.
          if (kind === "tag-create") body.ref = "custom-build-tag";
          const header: Header = {
            "ce-type": `net.pingcap.tibuild.devbuild.${event}`,
            "ce-paramproduct": product,
            "ce-paramgitrevision": sha,
            "ce-paramplatform": `linux/${arch}`,
          };
          const trigger = load<Trigger>(
            `${routeDirectory}fake-github-${routeKind}-single-platform.yaml`,
          );
          assertEquals(
            trigger.spec.bindings?.find((binding) =>
              binding.name === "ce-context"
            )?.value,
            "$(extensions.ce-context)",
          );
          const candidates = routes.filter((route) =>
            route.trigger.metadata.labels.type ===
              `fake-github-${routeKind}`
          );
          assertEquals(
            candidates.filter((route) => filter(route.trigger, body, header))
              .length,
            1,
          );
          assertEquals(
            trigger.spec.template.ref,
            "build-component-single-platform",
          );
          assertEquals(
            overlay(trigger, "component", body, header),
            product,
          );
          assertEquals(
            overlay(trigger, "source", body, header, "revision"),
            kind === "tag-create" ? body.ref : sha,
          );
          assertEquals(
            overlay(trigger, "source", body, header, "refspec"),
            kind === "pr"
              ? `+${sha}:pull/42`
              : kind === "branch-push"
              ? `+${sha}:refs/heads/feature/test`
              : kind === "commit"
              ? `${sha} +refs/tags/*:refs/tags/*`
              : `+refs/tags/${body.ref}:refs/tags/${body.ref}`,
          );

          assertEquals(
            overlay(trigger, "custom-params", body, header, "profile"),
            "release",
          );
          assertEquals(
            overlay(trigger, "registry", body, header),
            "us-docker.pkg.dev/pingcap-testing-account/dev",
          );
          assertEquals(
            overlay(
              trigger,
              "custom-params",
              body,
              header,
              "credentials-secret",
            ),
            "github-pat-secret",
          );
          assertEquals(
            overlay(trigger, "custom-params", body, header, "os"),
            "linux",
          );
          assertEquals(
            overlay(trigger, "custom-params", body, header, "arch"),
            arch,
          );
          assertEquals(
            overlay(
              trigger,
              "custom-params",
              body,
              header,
              "credentials-workspace",
            ),
            "git-credentials",
          );
          const resource =
            product === "tidb-cse" || product === "qdrant-on-tidb"
              ? "80Gi"
              : "30Gi";
          assertEquals(
            overlay(
              trigger,
              "resource-config",
              body,
              header,
              "sourceWsSize",
            ),
            resource,
          );
          for (
            const platform of ["linux", "darwin/amd64", "darwin/arm64"]
          ) {
            header["ce-paramplatform"] = platform;
            assertEquals(
              candidates.filter((route) => filter(route.trigger, body, header))
                .length,
              0,
            );
          }
          header["ce-paramplatform"] = `linux/${arch}`;
          header["ce-type"] = `net.pingcap.tibuild.hotfix.${event}`;
          assertEquals(
            candidates.filter((route) => filter(route.trigger, body, header))
              .length,
            0,
          );

          // A renamed / arbitrary fork keeps a different full name and is
          // rejected by the strict full_name allowlist.
          header["ce-type"] = `net.pingcap.tibuild.devbuild.${event}`;
          const renamedFork = payload("custom-owner/custom-fork", routeKind);
          if (kind === "commit") renamedFork.ref = sha;
          if (kind === "tag-create") renamedFork.ref = "custom-build-tag";
          assertEquals(
            candidates.filter((route) =>
              filter(route.trigger, renamedFork, header)
            ).length,
            0,
            `${product}/${kind}/${arch}: renamed fork must be rejected`,
          );
        });
      }
    }
  }
});

Deno.test("legacy canonical events and old products retain shared route behavior", () => {
  for (const kind of ["branch-push", "pr", "tag-create"]) {
    const trigger = load<Trigger>(
      `${routeDirectory}fake-github-${kind}-single-platform.yaml`,
    );
    const header: Header = {
      "ce-type": "net.pingcap.tibuild.devbuild.push",
      "ce-paramplatform": "linux/amd64",
    };
    for (const product of products) {
      const body = payload(`tidbcloud/${product}`, kind);
      header["ce-type"] = "net.pingcap.tibuild.devbuild." +
        ({
          "branch-push": "push",
          pr: "pull_request",
          "tag-create": "create",
        }[kind]);
      assert(filter(trigger, body, header));
      assertEquals(overlay(trigger, "component", body, header), product);
      assertEquals(
        overlay(trigger, "source", body, header, "revision"),
        kind === "tag-create" ? body.ref : sha,
      );
    }
    for (
      const [repo, component, timeout] of [
        ["pingcap/tidb", "tidb", "40m"],
        [
          "tidbcloud/cloud-storage-engine",
          "tikv",
          "2h30m",
        ],
        ["pingcap/ticse", "tikv", "2h30m"],
        [
          "tidbcloud/tiflash-cse",
          "tiflash",
          "2h",
        ],
      ]
    ) {
      const body = payload(repo, kind);
      header["ce-paramproduct"] = component;
      for (const engine of ["devbuild", "hotfix"]) {
        header["ce-type"] = `net.pingcap.tibuild.${engine}.push`;
        assert(filter(trigger, body, header));
        assertEquals(overlay(trigger, "component", body, header), component);
        assertEquals(
          overlay(trigger, "resource-config", body, header, "timeout"),
          timeout,
        );

        assertEquals(
          overlay(
            trigger,
            "custom-params",
            body,
            header,
            "credentials-secret",
          ),
          "mac-ssh-credentials",
        );
        assertEquals(
          overlay(trigger, "registry", body, header),
          `us-docker.pkg.dev/pingcap-testing-account/${
            engine === "hotfix" ? "hotfix" : "dev"
          }`,
        );
        assertEquals(
          overlay(trigger, "source", body, header, "revision"),
          kind === "tag-create" ? body.ref : sha,
        );
        assertEquals(
          overlay(trigger, "source", body, header, "ref"),
          kind === "pr"
            ? "main"
            : kind === "branch-push"
            ? "feature/test"
            : body.ref,
        );
      }
    }
    delete header["ce-paramproduct"];
  }
});

Deno.test("old products retain multi-platform and Darwin routing", () => {
  for (const kind of ["branch-push", "pr", "tag-create"]) {
    const routes = [
      ...expandGlobSync(`${routeDirectory}fake-github-${kind}*.yaml`, {
        root: root.pathname,
      }),
    ]
      .map((entry) => load<Trigger>(entry.path));
    for (
      const [repo, product, expected] of [
        // Allow-listed upstream repositories keep multi-platform/Darwin routing.
        ["pingcap/tidb", "tidb", 1],
        ["tidbcloud/cloud-storage-engine", "tikv", 1],
        ["pingcap/ticse", "tikv", 1],
        // Renamed / arbitrary forks are rejected: the allowlist keys on full_name.
        ["custom-owner/custom-fork", "tidb", 0],
        ["custom-owner/tidb", "tidb", 0],
      ] as const
    ) {
      const body = payload(repo, kind);
      const header: Header = {
        "ce-type": "net.pingcap.tibuild.devbuild.push",
        "ce-paramproduct": product,
      };
      for (
        const platform of [
          "linux/amd64",
          "linux/arm64",
          "linux",
          "darwin/amd64",
          "darwin/arm64",
        ]
      ) {
        header["ce-paramplatform"] = platform;
        assertEquals(
          routes.filter((route) => filter(route, body, header)).length,
          expected,
          `${kind}/${repo}/${platform}`,
        );
      }
    }
  }
});

Deno.test("TiCSE keeps both source identities and TiKV manual-build contracts", async (t) => {
  for (const kind of ["branch-push", "pr", "tag-create"]) {
    const routes = ["", "-single-platform", "-darwin"].map((suffix) =>
      load<Trigger>(`${routeDirectory}fake-github-${kind}${suffix}.yaml`)
    );
    for (const repo of cseRepositories) {
      const body = payload(repo, kind);
      for (const engine of ["devbuild", "hotfix"]) {
        for (const product of ["", "tikv", repo.split("/")[1]]) {
          for (
            const platform of [
              "",
              "linux",
              "linux/amd64",
              "linux/arm64",
              "darwin/amd64",
              "darwin/arm64",
            ]
          ) {
            await t.step(
              `${repo}/${kind}/${engine}/${product}/${platform}`,
              () => {
                const header: Header = {
                  "ce-type": `net.pingcap.tibuild.${engine}.${
                    {
                      "branch-push": "push",
                      pr: "pull_request",
                      "tag-create": "create",
                    }[kind]
                  }`,
                  "ce-paramproduct": product,
                  "ce-paramplatform": platform,
                  // CSE source identity and revision remain payload-derived.
                  "ce-paramgithubrepo": "custom-owner/custom-fork",
                  "ce-paramgitrevision": "f".repeat(40),
                };
                const selected = routes.filter((route) =>
                  filter(route, body, header)
                );
                assertEquals(selected.length, 1);
                const trigger = selected[0];
                const expectedTemplate = platform.startsWith("linux/")
                  ? "build-component-single-platform"
                  : platform.startsWith("darwin/")
                  ? "build-component-darwin-mac"
                  : "build-component-all-platforms-mac";
                assertEquals(trigger.spec.template.ref, expectedTemplate);
                assertEquals(
                  overlay(trigger, "component", body, header),
                  "tikv",
                );
                for (
                  const [field, expected] of Object.entries({
                    timeout: "2h30m",
                    sourceWsSize: "100Gi",
                    cpu: "12",
                    memory: "48Gi",
                  })
                ) {
                  assertEquals(
                    overlay(trigger, "resource-config", body, header, field),
                    expected,
                  );
                }
                assertEquals(
                  overlay(trigger, "registry", body, header),
                  `us-docker.pkg.dev/pingcap-testing-account/${
                    engine === "hotfix" ? "hotfix" : "dev"
                  }`,
                );
                for (
                  const [profile, expected] of [["", "release"], [
                    "community",
                    "release",
                  ], ["nextgen", "nextgen"]]
                ) {
                  header["ce-paramprofile"] = profile;
                  assertEquals(
                    overlay(trigger, "custom-params", body, header, "profile"),
                    expected,
                  );
                }
                if (platform.startsWith("linux/")) {
                  assertEquals(
                    overlay(trigger, "source", body, header, "revision"),
                    kind === "tag-create" ? body.ref : sha,
                  );
                }
                const params = trigger.spec.bindings!;
                const shared = params.find((param) =>
                  param.ref === `github-${kind}`
                );
                const gitUrl = shared
                  ? load<{ spec: { params: Param[] } }>(
                    `tekton/v1/triggers/bindings/${shared.ref}.yaml`,
                  ).spec.params.find((param) => param.name === "git-url")?.value
                  : params.find((param) => param.name === "git-url")?.value;
                assertEquals(
                  gitUrl,
                  "https://github.com/$(body.repository.full_name).git",
                );
                if (shared) {
                  const revision = load<{ spec: { params: Param[] } }>(
                    `tekton/v1/triggers/bindings/${shared.ref}.yaml`,
                  ).spec.params.find((param) => param.name === "git-revision")
                    ?.value;
                  assertEquals(
                    revision,
                    kind === "branch-push"
                      ? "$(body.after)"
                      : kind === "pr"
                      ? "$(body.pull_request.head.sha)"
                      : "$(body.ref)",
                  );
                }
                // The product header cannot pick a component: the component
                // is derived from the allowlisted repository, so naming
                // another one changes neither the route nor the build.
                header["ce-paramproduct"] = "tidb";
                const hijack = routes.filter((route) =>
                  filter(route, body, header)
                );
                assertEquals(hijack.length, 1);
                assertEquals(
                  overlay(hijack[0], "component", body, header),
                  "tikv",
                );
              },
            );
          }
        }
      }
    }
    const header: Header = {
      "ce-paramproduct": "tikv",
      "ce-paramgithubrepo": "pingcap/ticse",
    };
    for (
      const repo of [
        "pingcap/cloud-storage-engine",
        "tidbcloud/ticse",
        "custom-owner/ticse",
        "dillon-zheng/cse-migration",
      ]
    ) {
      for (const platform of ["", "linux/amd64", "darwin/arm64"]) {
        header["ce-paramplatform"] = platform;
        assertEquals(
          routes.filter((route) => filter(route, payload(repo, kind), header))
            .length,
          0,
          repo,
        );
      }
    }
  }
});

Deno.test("TiCSE formal routes preserve branches, tags and the version placeholder", () => {
  const directory = "tekton/v1/triggers/triggers/env-gcp/_/";
  const push = load<Trigger>(`${directory}git-push-branch-build-ng.yaml`);
  const tag = load<Trigger>(`${directory}git-create-tag-build-ng.yaml`);
  const branch = load<Trigger>(`${directory}git-create-branch-ng.yaml`);
  for (const repo of cseRepositories) {
    const body = payload(repo, "branch-push");
    for (
      const name of [
        "cloud-engine",
        "dedicated",
        "release-nextgen-202609",
        "release-nextgen-26.3.21-20261111",
      ]
    ) {
      body.ref = `refs/heads/${name}`;
      assert(filter(push, body), `${repo}/${name}`);
    }
    for (const name of ["master", "main", "feature/test"]) {
      body.ref = `refs/heads/${name}`;
      assertFalse(filter(push, body), `${repo}/${name}`);
    }
    // A tag event carries `ref_type`, which the tag trigger requires.
    const tagBody = payload(repo, "tag-create");
    for (const version of ["v26.3.21", "v8.5.4-nextgen.202510.1"]) {
      tagBody.ref = version;
      assert(filter(tag, tagBody), `${repo}/${version}`);
    }
    for (const version of ["v8.5.4", "custom-build-tag", "v26.3.21-rc.1"]) {
      tagBody.ref = version;
      assertFalse(filter(tag, tagBody), `${repo}/${version}`);
    }
    // The branch-push route was raised to 1h in #5588; the tag route still
    // carries the older 30m budget.
    for (const [trigger, timeout] of [[push, "1h"], [tag, "30m"]] as const) {
      assertEquals(overlay(trigger, "component", body, {}), "tikv");
      assertEquals(overlay(trigger, "profile", body, {}), "nextgen");
      for (
        const [field, expected] of Object.entries({
          timeout,
          sourceWsSize: "100Gi",
          cpu: "12",
          memory: "48Gi",
        })
      ) {
        assertEquals(
          overlay(trigger, "resource-config", body, {}, field),
          expected,
        );
      }
      assertEquals(trigger.spec.template.ref, "build-component-linux");
    }
    // A branch-creation event carries `ref_type` too.
    const branchBody: Body = {
      ...payload(repo, "branch-push"),
      ref_type: "branch",
    };
    for (
      const name of [
        "release-nextgen-202609",
        "release-nextgen-26.3.21-20261111",
      ]
    ) {
      branchBody.ref = name;
      assert(filter(branch, branchBody), `${repo}/${name}`);
    }
    branchBody.ref = "cloud-engine";
    assertFalse(filter(branch, branchBody));
    assertEquals(
      branch.spec.template.ref,
      "bump-placeholder-version-in-readme",
    );
  }
  const formalParams = load<{ spec: { params: Param[] } }>(
    "tekton/v1/triggers/bindings/gcp-ng-build-params.yaml",
  );
  assertEquals(
    formalParams.spec.params.find((param) => param.name === "registry")?.value,
    "us-docker.pkg.dev/pingcap-testing-account/tidbx",
  );
  for (
    const repo of [
      "pingcap/cloud-storage-engine",
      "tidbcloud/ticse",
      "custom-owner/ticse",
      "dillon-zheng/cse-migration",
    ]
  ) {
    const body: Body = payload(repo, "branch-push");
    body.ref = "refs/heads/cloud-engine";
    assertFalse(filter(push, body));
    body.ref = "v26.3.21";
    body.ref_type = "tag";
    assertFalse(filter(tag, body));
    body.ref = "release-nextgen-202609";
    body.ref_type = "branch";
    assertFalse(filter(branch, body));
  }
});

Deno.test("template run counts and existing Pipeline/Task contracts are preserved", () => {
  for (
    const [name, count] of [["component-single-platform", 1], [
      "serverless-linux",
      2,
    ]] as const
  ) {
    const template = load<
      {
        spec: {
          params: { name: string; default?: string }[];
          resourcetemplates: {
            metadata: { annotations: Record<string, string> };
            spec: {
              params: Param[];
              workspaces: { name: string; secret?: { secretName: string } }[];
            };
          }[];
        };
      }
    >(`tekton/v1/triggers/templates/_/build-${name}.yaml`);
    assertEquals(template.spec.resourcetemplates.length, count);
    if (name === "component-single-platform") {
      const defaults = Object.fromEntries(
        template.spec.params.map((param) => [param.name, param.default]),
      );

      assertEquals(defaults["credentials-secret"], "mac-ssh-credentials");
      assertEquals(defaults["credentials-workspace"], "mac-ssh-credentials");
    }
    for (const run of template.spec.resourcetemplates) {
      assertEquals(
        run.metadata.annotations["tekton.dev/ce-context"],
        "$(tt.params.ce-context)",
      );
      const params = Object.fromEntries(
        run.spec.params.map((param) => [param.name, param.value]),
      );

      assertFalse("deliver-artifacts" in params);
      assertFalse("require-artifacts" in params);
      const workspaces = run.spec.workspaces.map((workspace) => workspace.name);
      if (name === "serverless-linux") {
        assert(workspaces.includes("git-credentials"));
        assertFalse(workspaces.includes("mac-ssh-credentials"));
      } else {
        assert(workspaces.includes("$(tt.params.credentials-workspace)"));
        assertEquals(
          run.spec.workspaces.find((workspace) =>
            workspace.name === "$(tt.params.credentials-workspace)"
          )?.secret?.secretName,
          "$(tt.params.credentials-secret)",
        );
      }
    }
  }
  const pipeline = load<
    {
      spec: {
        params: { name: string }[];
        results: { name: string; value: string }[];
        tasks: {
          name: string;
          taskRef: { name: string };
          params: Param[];
          when?: { input: string; operator: string; values: string[] }[];
        }[];
      };
    }
  >("tekton/v1/pipelines/pingcap-build-package-linux.yaml");
  assertEquals(pipeline.spec.tasks.map((t) => t.name), [
    "checkout",
    "get-release-ver",
    "get-binaries-builder",
    "build-binaries",
    "build-images",
    "deliver-binaries",
    "deliver-images",
  ]);
  assertEquals(
    Object.fromEntries(
      pipeline.spec.results.map((result) => [result.name, result.value]),
    ),
    {
      "git-auth-mode": "$(tasks.checkout.results.git-auth-mode)",
      "pushed-binaries": "$(tasks.build-images.results.pushed-binaries)",
      "pushed-images": "$(tasks.build-images.results.pushed)",
    },
  );
  for (const param of pipeline.spec.params) {
    assertFalse(
      [
        "artifacts-revision",
        "versioning-strategy-url",
        "deliver-artifacts",
        "require-artifacts",
      ].includes(param.name),
    );
  }
  const definitions = [
    ...expandGlobSync("tekton/v1/tasks/**/*.yaml", { root: root.pathname }),
  ].filter((entry) => entry.name !== "kustomization.yaml").map((entry) =>
    load<{ metadata: { name: string }; spec: { params?: { name: string }[] } }>(
      entry.path,
    )
  );
  for (const task of pipeline.spec.tasks) {
    const definition = definitions.find((definition) =>
      definition.metadata.name === task.taskRef.name
    );
    assert(definition, `missing Task: ${task.taskRef.name}`);
    const declared = definition.spec.params?.map((param) => param.name) ?? [];
    for (const param of task.params ?? []) {
      assert(
        declared.includes(param.name),
        `${task.name} passes undeclared parameter ${param.name}`,
      );
    }
    if (task.name === "build-binaries") assertEquals(task.when, undefined);
    if (task.name === "build-images") {
      assertEquals(task.when, [{
        input: "$(params.push)",
        operator: "in",
        values: ["true"],
      }]);
    }
    if (task.name.startsWith("deliver-")) {
      assert(task.when?.[1].input.startsWith("$(tasks.build-images.results."));

      assertEquals(task.when?.[0], {
        input: "$(params.publisher-url)",
        operator: "notin",
        values: ["false", ""],
      });
      assertEquals(task.when?.length, task.name === "deliver-binaries" ? 3 : 2);
    }
  }
});

Deno.test("Serverless skips the binary delivery task for all registries", async (t) => {
  const pipeline = load<{
    spec: {
      tasks: {
        name: string;
        when?: { input: string; operator: string; values: string[] }[];
      }[];
    };
  }>("tekton/v1/pipelines/pingcap-build-package-linux.yaml");
  const delivery = pipeline.spec.tasks.find((task) =>
    task.name === "deliver-binaries"
  )!;
  const matches = (component: string, pushed: string) =>
    delivery.when!.every((condition) => {
      const input = condition.input
        .replace("$(params.component)", component)
        .replace("$(params.publisher-url)", "http://publisher")
        .replace("$(tasks.build-images.results.pushed-binaries)", pushed);
      assertEquals(condition.operator, "notin");
      return !condition.values.includes(input);
    });
  for (const product of products) {
    await t.step(product, () => {
      for (const registry of ["serverless", "dev"]) {
        const pushed =
          `oci:\n  repo: us-docker.pkg.dev/pingcap-testing-account/${registry}/tidbcloud/${product}/package\n  tag: main-0123456_linux_amd64`;
        assertFalse(matches(product, pushed));
      }
    });
  }
  for (const component of ["tidb", "pd", "tikv", "tiflow", "tiflash"]) {
    await t.step(component, () => {
      assert(
        matches(
          component,
          "oci:\n  repo: test/package\n  tag: v8.5.3_linux_amd64",
        ),
      );
      assertFalse(matches(component, "{}"));
      assertFalse(matches(component, '"{}"'));
    });
  }
});

Deno.test("builder image override is only shape-checked inside the cluster", () => {
  // Which builder images a caller may force is product policy, decided by the
  // devbuild API where the request enters the system. Down here the value only
  // has to survive being used as a step `image:`, so upstream images pinned by
  // the artifacts config must pass while anything that could break out of the
  // field must not.
  const task = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-get-builder-image.yaml",
  );
  const get = task.spec.steps.find((step) => step.name === "get")!;
  const tmp = Deno.makeTempDirSync();
  try {
    const resultPath = `${tmp}/image-url`;
    const run = (value: string) =>
      command("sh", ["-c", get.script], {
        env: stepEnv(get, {
          "$(params.force-builder-image)": value,
          "$(results.image-url.path)": resultPath,
        }),
      });
    const rejected = (value: string) => {
      const result = new Deno.Command("sh", {
        args: ["-c", get.script],
        env: stepEnv(get, {
          "$(params.force-builder-image)": value,
          "$(results.image-url.path)": resultPath,
        }),
        stdout: "piped",
        stderr: "piped",
      }).outputSync();
      return !result.success;
    };

    for (
      const image of [
        // Serverless components build with the upstream images the artifacts
        // config pins, so a value allowlist here would reject them.
        "docker.io/library/golang:1.24.2-bullseye@sha256:f50ff25f8331682b44c1582974eb9e620fcb08052fc6ed434f93ca24636fc4d6",
        "public.ecr.aws/amazonlinux/amazonlinux:2023.5.20240805.0@sha256:03c807fdc5d40ab06b21c2e6d158c63c37d5149a127b7fdfa9e3c1150352ff20",
        "ghcr.io/pingcap-qe/cd/utils/release:v2025.10.12-7-gfdd779c",
      ]
    ) {
      assertEquals(run(image), `use force builder image: ${image}\n`);
      assertEquals(Deno.readTextFileSync(resultPath), image);
    }
    for (
      const image of [
        "docker.io/library/golang:1.24.2\nmalicious",
        "docker.io/library/golang:1.24.2 --entrypoint=/bin/sh",
        "golang:1.24.2; rm -rf /",
      ]
    ) {
      assert(rejected(image), `must reject ${JSON.stringify(image)}`);
    }
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("binary publisher regenerates its script and consumes only regular package files", () => {
  const step = load<{ spec: { steps: Step[] } }>(
    "tekton/v1/tasks/pingcap-build-images.yaml",
  ).spec.steps[0];
  const tmp = Deno.makeTempDirSync();
  try {
    const packages = tmp + "/.tibuild-release";
    const result = tmp + "/result";
    Deno.mkdirSync(packages);
    const generator = tmp + "/generate";
    const script = step.script.replaceAll("/workspace/", tmp + "/")
      .replaceAll("$(step.results.generated.path)", tmp + "/generated")
      .replaceAll("$(step.results.commit-title.path)", tmp + "/commit-title")
      .replaceAll("$(step.results.commit-time.path)", tmp + "/commit-time")
      .replaceAll("$(workspaces.source.path)", tmp + "/source")
      .replaceAll("$(params.component)", "test")
      .replaceAll("echo -n ", 'printf "%s" ');
    const run = (revision = sha) =>
      new Deno.Command("sh", {
        args: [
          "-c",
          `
        git() {
          if [ "$1" = clone ]; then
            mkdir -p "$TMPDIR"/artifacts/packages/scripts
            cp "$GENERATOR" "$TMPDIR"/artifacts/packages/scripts/gen-package-artifacts-with-config.sh
            printf '#!/bin/sh\\ntouch "$9"\\n' > "$TMPDIR"/artifacts/packages/scripts/gen-package-images-with-config.sh
            chmod +x "$TMPDIR"/artifacts/packages/scripts/gen-package-images-with-config.sh
          else
            echo "$HEAD_SHA"
          fi
        }
        ${script}`,
          "generate",
          tmp + "/images",
        ],
        env: {
          ...stepEnv(step, {
            "$(workspaces.source.path)": tmp,
            "$(results.pushed-binaries.path)": result,
            "$(params.artifacts-revision)": revision,
          }),
          GENERATOR: generator,
          HEAD_SHA: sha,
          TMPDIR: tmp,
        },
        stdout: "piped",
        stderr: "piped",
      }).outputSync().success;
    Deno.writeTextFileSync(generator, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    assert(run());
    assertEquals(Deno.readTextFileSync(result), '"{}"');
    Deno.writeTextFileSync(
      generator,
      `#!/bin/sh
cat > "$9" <<'SCRIPT'
#!/bin/sh
[ "$1" = -p ] && [ "$(cat "$3/package")" = data ] && echo pushed > "$5"
SCRIPT
chmod +x "$9"
`,
    );
    Deno.writeTextFileSync(packages + "/package", "data");
    Deno.writeTextFileSync(packages + "/publish.sh", "exit 1");
    assert(run());
    assertEquals(Deno.readTextFileSync(result).trim(), "pushed");
    assertEquals(Deno.readTextFileSync(tmp + "/generated"), "true");
    assertFalse(run("different"));
    Deno.symlinkSync(result, packages + "/link");
    assertFalse(run());
    Deno.removeSync(packages + "/link");
    Deno.renameSync(packages, tmp + "/real");
    Deno.symlinkSync(tmp + "/real", packages);
    assertFalse(run());
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
});
