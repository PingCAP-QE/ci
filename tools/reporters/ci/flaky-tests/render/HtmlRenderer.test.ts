import { assertFalse, assertStringIncludes } from "@std/assert";
import type { CaseAgg, ReportData } from "../core/types.ts";
import { HtmlRenderer } from "./HtmlRenderer.ts";

const emptyReport: ReportData = {
  window: {
    from: "2026-11-22T00:00:00.000Z",
    to: "2026-11-23T00:00:00.000Z",
    thresholdMs: 100000,
    repo: "tikv/pd",
    branch: "release-nextgen-202603",
  },
  summary: {
    repos: 0,
    suites: 0,
    cases: 0,
    flakyCases: 0,
    thresholdedCases: 0,
  },
  byTeam: [],
  bySuite: [],
  byCase: [],
  topFlakyCases: [],
};

Deno.test("filters out nonqualifying reports without hiding current or prior flaky evidence", () => {
  const row: CaseAgg = {
    repo: "tikv/pd",
    branch: "master",
    suite_name: "pkg/schedule",
    case_name: "TestScheduler",
    flakyCount: 1,
    thresholdedCount: 0,
    owner: "UNOWNED",
  };
  for (
    const [flakyCount, thresholdedCount, previousWeekFlakyCount] of [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]
  ) {
    const testCase = {
      ...row,
      flakyCount,
      thresholdedCount,
      previousWeekFlakyCount,
    };
    const report: ReportData = {
      ...emptyReport,
      window: { ...emptyReport.window, branch: "master<" },
      summary: {
        ...emptyReport.summary,
        cases: 1,
        flakyCases: flakyCount,
        thresholdedCases: thresholdedCount,
      },
      byCase: [testCase],
      topFlakyCases: [testCase],
    };
    const html = new HtmlRenderer({ email: true }).render(report);
    assertFalse(html.includes("No problem testcase reports were received"));
    if (flakyCount || thresholdedCount || previousWeekFlakyCount) {
      assertStringIncludes(html, "TestScheduler");
      assertStringIncludes(html, "<table");
    } else {
      assertStringIncludes(html, "no cases met the flaky or duration criteria");
      assertStringIncludes(html, "master&lt;");
      assertFalse(html.includes("<table"));
    }
  }
});
