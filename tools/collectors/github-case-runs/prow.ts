import { issue } from "../../../scripts/prow-broker.ts";
import { main } from "./main.ts";

const repo = Deno.env.get("PARAM_REPO");
if (!repo || Deno.env.get("REPOSITORY_ID") !== "492109999") {
  throw new Error("Invalid collector configuration");
}
const token = await issue(repo, { actions: "read" });
const metadata = await fetch("https://api.github.com/repositories/492109999", {
  headers: { Authorization: "Bearer " + token },
  redirect: "error",
  signal: AbortSignal.timeout(15000),
});
if (!metadata.ok || (await metadata.json()).full_name !== repo) {
  throw new Error("Unexpected collector repository");
}
await main(token);
