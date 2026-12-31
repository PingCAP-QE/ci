import { assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { ConfigLoader } from "./core/ConfigLoader.ts";
import { Database } from "./core/Database.ts";
import { main } from "./main.ts";
import { EmailClient } from "./utils/EmailClient.ts";

Deno.test("the reporter requires verified TLS for both database inputs", () => {
  const loader = new ConfigLoader();
  const { config } = loader.parse([]);
  for (
    const dbUrl of [
      "mysql://user:pass@db.example:3306/flaky?ssl=false",
      undefined,
    ]
  ) {
    const db = loader.determineDbConfig({
      ...config,
      dbUrl,
      dbHost: "db.example",
      dbUser: "user",
      dbName: "flaky",
    });
    assertEquals(db.ssl, { rejectUnauthorized: true, verifyIdentity: true });
  }
});

Deno.test("PD release report sends an explicit empty HTML body", async () => {
  const db = Database.prototype;
  const originals = {
    connect: db.connect,
    close: db.close,
    fetchRuns: db.fetchRuns,
  };
  const smtp = ConfigLoader.prototype.determineSmtpConfig;
  const send = EmailClient.prototype.sendHtml;
  const write = Deno.writeTextFile;
  const files = new Map<string, string>();
  const emails: string[] = [];
  const windows: string[][] = [];
  try {
    db.connect = () => Promise.resolve();
    db.close = () => Promise.resolve();
    db.fetchRuns = (window) => {
      windows.push([window.from.toISOString(), window.to.toISOString()]);
      return Promise.resolve([]);
    };
    ConfigLoader.prototype.determineSmtpConfig = () => ({
      host: "smtp.example.invalid",
      port: 465,
      secure: true,
    });
    EmailClient.prototype.sendHtml = (_from, _to, _subject, body) => {
      emails.push(body);
      return Promise.resolve();
    };
    Deno.writeTextFile = (path, body) => {
      files.set(String(path), String(body));
      return Promise.resolve();
    };
    const result = await main([
      "--repo",
      "tikv/pd",
      "--branch",
      "release-nextgen-202603",
      "--from",
      "2026-11-22",
      "--to",
      "2026-11-23",
      "--db-url",
      "mysql://fixture:fixture@localhost:3306/reports",
      "--html",
      "flaky-report.html",
      "--json",
      "flaky-report.json",
      "--email-from",
      "sender@example.invalid",
      "--email-to",
      "reader@example.invalid",
    ]);
    assertEquals(result, 0);
    assertEquals(emails.length, 1);
    assertEquals(windows, [
      ["2026-11-22T00:00:00.000Z", "2026-11-23T00:00:00.000Z"],
      ["2026-11-21T00:00:00.000Z", "2026-11-22T00:00:00.000Z"],
    ]);
    for (const html of [emails[0], files.get("flaky-report.html") ?? ""]) {
      assertStringIncludes(html, "No problem testcase reports were received");
      assertStringIncludes(html, "tikv/pd");
      assertStringIncludes(html, "release-nextgen-202603");
      assertStringIncludes(html, windows[0][0]);
      assertStringIncludes(html, windows[0][1]);
      assertStringIncludes(html, "does not mean all CI builds passed");
      assertFalse(html.includes("<table"));
    }
    const { window } = JSON.parse(files.get("flaky-report.json") ?? "{}");
    assertEquals(window.repo, "tikv/pd");
    assertEquals(window.branch, "release-nextgen-202603");
  } finally {
    Object.assign(db, originals);
    ConfigLoader.prototype.determineSmtpConfig = smtp;
    EmailClient.prototype.sendHtml = send;
    Deno.writeTextFile = write;
  }
});
