import { assertEquals } from "@std/assert";
import { GithubIssueManager } from "./GithubIssueManager.ts";
import type { CaseAgg, ReportData } from "./types.ts";

type TestIssue = {
  number: number;
  title: string;
  state: "open" | "closed";
  html_url: string;
  closed_at?: string | null;
};

/**
 * Minimal octokit-like shape that matches what GithubIssueManager uses.
 */
type MockOctokit = {
  rest: {
    search: {
      issuesAndPullRequests: (
        params: { q: string },
      ) => Promise<{ data: { items: TestIssue[] } }>;
    };
    issues: {
      create: (
        params: {
          owner: string;
          repo: string;
          title: string;
          body: string;
        },
      ) => Promise<{ data: TestIssue }>;
      update: (
        params: {
          owner: string;
          repo: string;
          issue_number: number;
          state: string;
        },
      ) => Promise<{ data: TestIssue }>;
      addLabels: (
        _params: {
          owner: string;
          repo: string;
          issue_number: number;
          labels: string[];
        },
      ) => Promise<void>;
      createComment: (
        _params: {
          owner: string;
          repo: string;
          issue_number: number;
          body: string;
        },
      ) => Promise<void>;
    };
  };
};

function buildReport(): ReportData {
  return {
    window: { from: "2026-03-06", to: "2026-03-13", thresholdMs: 1000 },
    summary: {
      repos: 1,
      suites: 1,
      cases: 1,
      flakyCases: 1,
      thresholdedCases: 1,
    },
    byTeam: [],
    bySuite: [],
    byCase: [],
    topFlakyCases: [],
  };
}

function buildCase(): CaseAgg {
  return {
    repo: "pingcap/tidb",
    branch: "main",
    suite_name: "pkg/executor",
    case_name: "TestFlakyCase",
    flakyCount: 3,
    thresholdedCount: 1,
    owner: "@test-owner",
    latestFlakyBuildUrl: "https://ci.example.com/build/1",
    latestFlakyFoundAt: new Date("2026-03-12T12:00:00Z"),
  };
}

type MockOverrides = {
  search?: {
    issuesAndPullRequests?:
      MockOctokit["rest"]["search"]["issuesAndPullRequests"];
  };
  issues?: {
    create?: MockOctokit["rest"]["issues"]["create"];
    update?: MockOctokit["rest"]["issues"]["update"];
    addLabels?: MockOctokit["rest"]["issues"]["addLabels"];
    createComment?: MockOctokit["rest"]["issues"]["createComment"];
  };
};

function mockOctokit(overrides: MockOverrides = {}): MockOctokit {
  return {
    rest: {
      search: {
        issuesAndPullRequests: overrides.search?.issuesAndPullRequests ??
          (async () => ({ data: { items: [] as TestIssue[] } })),
      },
      issues: {
        create: overrides.issues?.create ??
          (async () => {
            throw new Error("unexpected create");
          }),
        update: overrides.issues?.update ??
          (async () => {
            throw new Error("unexpected update");
          }),
        addLabels: overrides.issues?.addLabels ?? (async () => {}),
        createComment: overrides.issues?.createComment ?? (async () => {}),
      },
    },
  };
}

function createManager(
  mock: MockOctokit,
  opts?: {
    allowCreate?: boolean;
    allowReopen?: boolean;
    allowComment?: boolean;
    mutationLimit?: number;
    dryRun?: boolean;
  },
  fetchFn?: typeof fetch,
): GithubIssueManager {
  return new GithubIssueManager({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    octokit: mock as any,
    token: "test-token",
    allowCreate: opts?.allowCreate ?? false,
    allowReopen: opts?.allowReopen ?? true,
    allowComment: opts?.allowComment ?? false,
    mutationLimit: opts?.mutationLimit ?? 10,
    dryRun: opts?.dryRun ?? false,
    labels: [],
    fetchFn,
    verbose: false,
  });
}

Deno.test("GithubIssueManager.sync reopens issues when latest flaky build started after issue closed", async () => {
  const issue: TestIssue = {
    number: 123,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/123",
    closed_at: "2026-03-03T12:00:00Z",
  };
  let reopenCalls = 0;
  const comments: string[] = [];
  const manager = createManager(mockOctokit({
    search: {
      issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
    },
    issues: {
      update: async () => {
        reopenCalls += 1;
        return { data: { ...issue, state: "open", closed_at: null } };
      },
      createComment: async (_params) => {
        comments.push(_params.body);
      },
    },
  }));
  const report = buildReport();
  const flakyCase = buildCase();

  await manager.sync(report, [flakyCase]);

  assertEquals(reopenCalls, 1);
  assertEquals(comments.length, 1);
  assertEquals(comments[0].includes("https://ci.example.com/build/1"), true);
  assertEquals(flakyCase.issue?.status, "reopened");
  assertEquals(flakyCase.issue?.state, "open");
  assertEquals(flakyCase.issue?.number, 123);
});

Deno.test("GithubIssueManager.sync keeps issue closed when latest flaky build is not newer than closed_at", async () => {
  const issue: TestIssue = {
    number: 456,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/456",
    closed_at: "2026-03-10T12:00:01Z",
  };
  let reopenCalls = 0;
  const manager = createManager(mockOctokit({
    search: {
      issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
    },
    issues: {
      update: async () => {
        reopenCalls += 1;
        return { data: issue };
      },
    },
  }));
  const report = buildReport();
  const flakyCase = {
    ...buildCase(),
    latestFlakyFoundAt: new Date("2026-03-10T12:00:00Z"),
  };

  await manager.sync(report, [flakyCase]);

  assertEquals(reopenCalls, 0);
  assertEquals(flakyCase.issue?.status, "closed");
  assertEquals(flakyCase.issue?.state, "closed");
  assertEquals(flakyCase.issue?.number, 456);
  assertEquals(
    flakyCase.issue?.note,
    "skip reopen: latest flaky build started_at 2026-03-10T12:00:00.000Z <= closed_at 2026-03-10T12:00:01.000Z (branch=main)",
  );
});

Deno.test("GithubIssueManager.sync reopens issue even if it was closed in current window (build after closed_at)", async () => {
  const issue: TestIssue = {
    number: 789,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/789",
    closed_at: "2026-03-10T12:00:01Z",
  };
  let reopenCalls = 0;
  const manager = createManager(mockOctokit({
    search: {
      issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
    },
    issues: {
      update: async () => {
        reopenCalls += 1;
        return { data: { ...issue, state: "open", closed_at: null } };
      },
    },
  }));
  const report = buildReport();
  const flakyCase = {
    ...buildCase(),
    latestFlakyFoundAt: new Date("2026-03-12T01:00:00Z"),
  };

  await manager.sync(report, [flakyCase]);

  assertEquals(reopenCalls, 1);
  assertEquals(flakyCase.issue?.status, "reopened");
  assertEquals(flakyCase.issue?.state, "open");
  assertEquals(flakyCase.issue?.number, 789);
});

Deno.test("GithubIssueManager.sync uses Jenkins timestamp when available for reopen check", async () => {
  const issue: TestIssue = {
    number: 321,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/321",
    closed_at: "2026-03-10T12:00:00Z",
  };

  const jenkinsBuildUrl = "https://prow.tidb.net/jenkins/job/test/123/";
  const jenkinsStartedAt = new Date("2026-03-12T00:00:00Z");

  let reopenCalls = 0;
  const comments: string[] = [];

  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === `${jenkinsBuildUrl}api/json?tree=timestamp`) {
      return new Response(
        JSON.stringify({ timestamp: jenkinsStartedAt.getTime() }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const manager = createManager(
    mockOctokit({
      search: {
        issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
      },
      issues: {
        update: async () => {
          reopenCalls += 1;
          return { data: { ...issue, state: "open", closed_at: null } };
        },
        createComment: async (_params) => {
          comments.push(_params.body);
        },
      },
    }),
    undefined,
    fetchFn,
  );

  const report = buildReport();
  const flakyCase = {
    ...buildCase(),
    latestFlakyBuildUrl: jenkinsBuildUrl,
    latestFlakyFoundAt: new Date("2026-03-09T00:00:00Z"),
  };

  await manager.sync(report, [flakyCase]);

  assertEquals(reopenCalls, 1);
  assertEquals(comments.length, 1);
  assertEquals(comments[0].includes("jenkins.timestamp"), true);
  assertEquals(comments[0].includes(jenkinsBuildUrl), true);
  assertEquals(flakyCase.issue?.status, "reopened");
});

Deno.test("GithubIssueManager.sync uses Prow started.json when available for reopen check", async () => {
  const issue: TestIssue = {
    number: 654,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/654",
    closed_at: "2026-03-10T12:00:00Z",
  };

  const prowViewUrl =
    "https://prow.tidb.net/view/gs/prow-tidb-logs/pr-logs/pull/foo/bar/123";
  const startedJsonUrl =
    "https://storage.googleapis.com/prow-tidb-logs/pr-logs/pull/foo/bar/123/started.json";
  const prowStartedAt = new Date("2026-03-12T00:00:00Z");

  let reopenCalls = 0;
  const comments: string[] = [];

  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === startedJsonUrl) {
      return new Response(
        JSON.stringify({
          timestamp: Math.floor(prowStartedAt.getTime() / 1000),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const manager = createManager(
    mockOctokit({
      search: {
        issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
      },
      issues: {
        update: async () => {
          reopenCalls += 1;
          return { data: { ...issue, state: "open", closed_at: null } };
        },
        createComment: async (_params) => {
          comments.push(_params.body);
        },
      },
    }),
    undefined,
    fetchFn,
  );

  const report = buildReport();
  const flakyCase = {
    ...buildCase(),
    latestFlakyBuildUrl: prowViewUrl,
    latestFlakyFoundAt: new Date("2026-03-09T00:00:00Z"),
  };

  await manager.sync(report, [flakyCase]);

  assertEquals(reopenCalls, 1);
  assertEquals(comments.length, 1);
  assertEquals(comments[0].includes("prow.started.json"), true);
  assertEquals(comments[0].includes(prowViewUrl), true);
  assertEquals(flakyCase.issue?.status, "reopened");
});

Deno.test("GithubIssueManager.sync skips reopen when started_at cannot be resolved and no fallback exists", async () => {
  const issue: TestIssue = {
    number: 999,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/999",
    closed_at: "2026-03-10T12:00:00Z",
  };
  let reopenCalls = 0;
  const manager = createManager(mockOctokit({
    search: {
      issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
    },
    issues: {
      update: async () => {
        reopenCalls += 1;
        return { data: issue };
      },
    },
  }));
  const report = buildReport();
  const flakyCase = {
    ...buildCase(),
    latestFlakyBuildUrl: "https://ci.example.com/unknown/1",
    latestFlakyFoundAt: undefined,
  };

  await manager.sync(report, [flakyCase]);

  assertEquals(reopenCalls, 0);
  assertEquals(flakyCase.issue?.status, "closed");
  assertEquals(
    flakyCase.issue?.note,
    "skip reopen: missing latest flaky evidence (build_url/started_at/fallback time)",
  );
});

Deno.test("GithubIssueManager.sync prefers open issue over closed exact title match", async () => {
  const closedExact: TestIssue = {
    number: 200,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/200",
    closed_at: "2026-03-01T12:00:00Z",
  };
  const openLoose: TestIssue = {
    number: 100,
    title: "Flaky test: TestFlakyCase intermittently fails",
    state: "open",
    html_url: "https://github.com/pingcap/tidb/issues/100",
  };

  const searchModes: Array<"exact" | "loose"> = [];
  const manager = createManager(mockOctokit({
    search: {
      issuesAndPullRequests: async (
        _params: { q: string },
      ) => {
        const q = _params.q ?? "";
        // Loose search includes a case name term, exact search does not.
        searchModes.push(q.includes('"Flaky"') ? "loose" : "exact");
        if (q.includes('"Flaky"')) return { data: { items: [openLoose] } };
        return { data: { items: [closedExact] } };
      },
    },
  }));
  const report = buildReport();
  const flakyCase = buildCase();

  await manager.sync(report, [flakyCase]);

  assertEquals(searchModes, ["exact", "loose"]);
  assertEquals(flakyCase.issue?.number, 100);
  assertEquals(flakyCase.issue?.state, "open");
  assertEquals(flakyCase.issue?.status, "open");
});

Deno.test("GithubIssueManager.sync comments on the parent case issue instead of an open subtest issue", async () => {
  const parent: TestIssue = {
    number: 69695,
    title:
      "Flaky test: TestPlanStatsLoad in pkg/planner/core/casetest/planstats",
    state: "closed",
    html_url: "https://github.com/pingcap/tidb/issues/69695",
    closed_at: "2026-09-11T10:12:51Z",
  };
  const child: TestIssue = {
    number: 69696,
    title:
      "Flaky test: TestPlanStatsLoad/off in pkg/planner/core/casetest/planstats",
    state: "open",
    html_url: "https://github.com/pingcap/tidb/issues/69696",
  };
  const comments: Array<{ issue_number: number; body: string }> = [];
  let reopenCalls = 0;
  const manager = createManager(
    mockOctokit({
      search: {
        issuesAndPullRequests: () =>
          Promise.resolve({ data: { items: [child, parent] } }),
      },
      issues: {
        createComment: (params) => {
          comments.push(params);
          return Promise.resolve();
        },
        update: () => {
          reopenCalls += 1;
          return Promise.resolve({ data: { ...parent, state: "open" } });
        },
      },
    }),
    { allowCreate: true, allowComment: true, allowReopen: false },
  );
  const flakyCase = {
    ...buildCase(),
    branch: "release-8.5",
    suite_name: "//pkg/planner/core/casetest/planstats:planstats_test",
    case_name: "TestPlanStatsLoad",
  };

  await manager.sync(buildReport(), [flakyCase]);

  assertEquals(flakyCase.issue?.number, 69695);
  assertEquals(flakyCase.issue?.status, "closed");
  assertEquals(reopenCalls, 0);
  assertEquals(comments.length, 1);
  assertEquals(comments[0].issue_number, 69695);
  assertEquals(comments[0].body.includes("- Case: TestPlanStatsLoad\n"), true);
  assertEquals(comments[0].body.includes("- Branch: release-8.5"), true);
});

Deno.test("GithubIssueManager.sync matches literal case names without accepting partial search hits", async (t) => {
  const cases = [
    ["child", "TestFlakyCase", "TestFlakyCase/off", false],
    ["parent", "TestFlakyCase/off", "TestFlakyCase", false],
    ["sibling", "TestFlakyCase/off", "TestFlakyCase/on", false],
    ["nested child", "TestFlakyCase/off", "TestFlakyCase/off/nested", false],
    ["case suffix", "TestFlakyCase", "TestFlakyCaseExtra", false],
    ["number suffix", "TestFlakyCase", "TestFlakyCase2", false],
    ["underscore suffix", "TestFlakyCase", "TestFlakyCase_extra", false],
    ["unicode suffix", "TestFlakyCase", "TestFlakyCase中文", false],
    ["case prefix", "TestFlakyCase", "OtherTestFlakyCase", false],
    ["qualified prefix", "TestFlakyCase", "suite::TestFlakyCase", false],
    ["qualified suffix", "TestFlakyCase", "TestFlakyCase.method", false],
    ["hyphen suffix", "TestFlakyCase", "TestFlakyCase-extra", false],
    ["unrelated result", "TestFlakyCase", "TestOtherCase", false],
    ["renamed title", "TestFlakyCase", "TestFlakyCase", true],
    ["case normalization", "TestFlakyCase", "TESTFLAKYCASE", true],
    ["space normalization", " Test Case ", "TEST  CASE", true],
    ["quoted case", "TestFlakyCase", "`TestFlakyCase`", true],
    ["punctuation", "TestFlakyCase", "(TestFlakyCase),", true],
    ["literal regex characters", "TestCase[1]+(x)", "TestCase[1]+(x)", true],
    ["no regex expansion", "TestCase[1]+(x)", "TestCase1x", false],
    ["complete subtest", "TestFlakyCase/off", "TestFlakyCase/off", true],
  ] as const;
  for (const [name, caseName, titleCase, expectedMatch] of cases) {
    await t.step(name, async () => {
      const issue: TestIssue = {
        number: 100,
        title: `Flaky test: ${titleCase} intermittently fails in pkg/executor`,
        state: "open",
        html_url: "https://github.com/pingcap/tidb/issues/100",
      };
      const commentedIssues: number[] = [];
      const manager = createManager(
        mockOctokit({
          search: {
            issuesAndPullRequests: () =>
              Promise.resolve({ data: { items: [issue] } }),
          },
          issues: {
            createComment: (params) => {
              commentedIssues.push(params.issue_number);
              return Promise.resolve();
            },
          },
        }),
        { allowComment: true, allowReopen: false },
      );
      const flakyCase = { ...buildCase(), case_name: caseName };

      await manager.sync(buildReport(), [flakyCase]);

      assertEquals(flakyCase.issue?.number, expectedMatch ? 100 : undefined);
      assertEquals(flakyCase.issue?.status, expectedMatch ? "open" : "missing");
      assertEquals(commentedIssues, expectedMatch ? [100] : []);
    });
  }
});

Deno.test("GithubIssueManager.sync creates only the reported case after rejecting false search hits", async (t) => {
  for (const dryRun of [false, true]) {
    await t.step(dryRun ? "dry run" : "create", async () => {
      const falseHit: TestIssue = {
        number: 100,
        title: "Flaky test: TestFlakyCase/off in pkg/executor",
        state: "open",
        html_url: "https://github.com/pingcap/tidb/issues/100",
      };
      const createdTitles: string[] = [];
      const comments: number[] = [];
      const manager = createManager(
        mockOctokit({
          search: {
            issuesAndPullRequests: () =>
              Promise.resolve({ data: { items: [falseHit] } }),
          },
          issues: {
            create: (params) => {
              createdTitles.push(params.title);
              return Promise.resolve({
                data: {
                  ...falseHit,
                  number: 101,
                  title: params.title,
                  html_url: "https://github.com/pingcap/tidb/issues/101",
                },
              });
            },
            createComment: (params) => {
              comments.push(params.issue_number);
              return Promise.resolve();
            },
          },
        }),
        { allowCreate: true, allowComment: true, dryRun },
      );
      const flakyCase = buildCase();

      await manager.sync(buildReport(), [flakyCase]);

      assertEquals(flakyCase.issue?.status, "new");
      assertEquals(flakyCase.issue?.number, dryRun ? undefined : 101);
      assertEquals(
        createdTitles,
        dryRun ? [] : ["Flaky test: TestFlakyCase in pkg/executor"],
      );
      assertEquals(comments, []);
    });
  }
});

Deno.test("GithubIssueManager.sync prefers exact title when issue state is same", async () => {
  const openExact: TestIssue = {
    number: 300,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "open",
    html_url: "https://github.com/pingcap/tidb/issues/300",
  };
  const openLoose: TestIssue = {
    number: 120,
    title: "Flaky test: TestFlakyCase intermittently fails",
    state: "open",
    html_url: "https://github.com/pingcap/tidb/issues/120",
  };

  const manager = createManager(mockOctokit({
    search: {
      issuesAndPullRequests: async (
        _params: { q: string },
      ) => {
        const q = _params.q ?? "";
        if (q.includes('"Flaky"')) return { data: { items: [openLoose] } };
        return { data: { items: [openExact] } };
      },
    },
  }));
  const report = buildReport();
  const flakyCase = buildCase();

  await manager.sync(report, [flakyCase]);

  assertEquals(flakyCase.issue?.number, 300);
  assertEquals(flakyCase.issue?.state, "open");
  assertEquals(flakyCase.issue?.status, "open");
});

Deno.test("GithubIssueManager.sync can match issue from loose title query", async () => {
  const openLoose: TestIssue = {
    number: 140,
    title: "Flaky test: TestFlakyCase intermittently fails in executor",
    state: "open",
    html_url: "https://github.com/pingcap/tidb/issues/140",
  };

  let exactCalls = 0;
  let looseCalls = 0;
  const manager = createManager(mockOctokit({
    search: {
      issuesAndPullRequests: async (
        _params: { q: string },
      ) => {
        const q = _params.q ?? "";
        if (q.includes('"Flaky"')) {
          looseCalls += 1;
          return { data: { items: [openLoose] } };
        }
        exactCalls += 1;
        return { data: { items: [] } };
      },
    },
  }));
  const report = buildReport();
  const flakyCase = buildCase();

  await manager.sync(report, [flakyCase]);

  assertEquals(exactCalls, 1);
  assertEquals(looseCalls, 1);
  assertEquals(flakyCase.issue?.number, 140);
  assertEquals(flakyCase.issue?.state, "open");
  assertEquals(flakyCase.issue?.status, "open");
});

Deno.test("GithubIssueManager.sync comments on closed issues without reopening", async (t) => {
  const cases = [
    ["comments enabled", true, false, 1],
    ["comments disabled", false, false, 0],
    ["dry run", true, true, 0],
  ] as const;
  for (const [name, allowComment, dryRun, expected] of cases) {
    await t.step(name, async () => {
      const issue: TestIssue = {
        number: 555,
        title: "Flaky test: TestFlakyCase in pkg/executor",
        state: "closed",
        html_url: "https://github.com/pingcap/tidb/issues/555",
        closed_at: "2026-03-01T12:00:00Z",
      };
      let reopenCalls = 0;
      const comments: string[] = [];
      const manager = createManager(
        mockOctokit({
          search: {
            issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
          },
          issues: {
            update: async () => {
              reopenCalls += 1;
              return { data: { ...issue, state: "open", closed_at: null } };
            },
            createComment: async (params) => {
              assertEquals(params.issue_number, issue.number);
              comments.push(params.body);
            },
          },
        }),
        { allowReopen: false, allowComment, dryRun },
      );
      const flakyCase = { ...buildCase(), branch: "release-8.5" };

      await manager.sync(buildReport(), [flakyCase]);

      assertEquals(reopenCalls, 0);
      assertEquals(flakyCase.issue?.status, "closed");
      assertEquals(flakyCase.issue?.state, "closed");
      assertEquals(comments.length, expected);
      if (expected > 0) {
        assertEquals(comments[0].includes("- Branch: release-8.5"), true);
        assertEquals(comments[0].includes("- Flaky Count: 3"), true);
      }
    });
  }
});

Deno.test("GithubIssueManager.sync comments only top-N cases within the same issue key", async () => {
  const issue: TestIssue = {
    number: 555,
    title: "Flaky test: TestFlakyCase in pkg/executor",
    state: "open",
    html_url: "https://github.com/pingcap/tidb/issues/555",
  };
  const comments: string[] = [];
  const manager = createManager(
    mockOctokit({
      search: {
        issuesAndPullRequests: async () => ({ data: { items: [issue] } }),
      },
      issues: {
        createComment: async (_params) => {
          comments.push(_params.body);
        },
      },
    }),
    { allowComment: true, mutationLimit: 1 },
  );
  const report = buildReport();
  const mainCase = {
    ...buildCase(),
    branch: "main",
    flakyCount: 5,
  };
  const releaseCase = {
    ...buildCase(),
    branch: "release-8.5",
    flakyCount: 1,
  };

  await manager.sync(report, [releaseCase, mainCase]);

  assertEquals(comments.length, 1);
  assertEquals(comments[0].includes("- Branch: main"), true);
  assertEquals(mainCase.issue?.status, "open");
  assertEquals(releaseCase.issue?.status, "open");
});

Deno.test("GithubIssueManager.sync creates shared issue from the top-ranked case in a mutable group", async () => {
  const createBodies: string[] = [];
  const manager = createManager(
    mockOctokit({
      search: {
        issuesAndPullRequests: async () => ({ data: { items: [] } }),
      },
      issues: {
        create: async (_params) => {
          createBodies.push(_params.body);
          return {
            data: {
              number: 556,
              title: "Flaky test: TestFlakyCase in pkg/executor",
              state: "open" as const,
              html_url: "https://github.com/pingcap/tidb/issues/556",
            },
          };
        },
      },
    }),
    { allowCreate: true, mutationLimit: 1 },
  );
  const report = buildReport();
  const mainCase = {
    ...buildCase(),
    branch: "main",
    flakyCount: 5,
  };
  const releaseCase = {
    ...buildCase(),
    branch: "release-8.5",
    flakyCount: 1,
  };

  await manager.sync(report, [releaseCase, mainCase]);

  assertEquals(createBodies.length, 1);
  assertEquals(createBodies[0].includes("- Branch: main"), true);
  assertEquals(mainCase.issue?.status, "new");
  assertEquals(releaseCase.issue?.status, "new");
});
