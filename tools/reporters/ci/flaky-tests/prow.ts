// The Prow entry point never falls back to a standing GitHub credential.
import { main } from "./main.ts";
import { issueToken } from "./core/ReporterToken.ts";

const repo = Deno.env.get("PARAM_REPO");
if (!repo) throw new Error("Missing reporter repository");
const identity = await Deno.readTextFile(
  "/var/run/secrets/kubernetes.io/serviceaccount/token",
);
const token = await issueToken(
  Deno.env.get("TOKEN_BROKER_URL") ?? "",
  repo,
  identity.trim(),
  Deno.env.get("CSE_ID"),
);
Deno.env.set("GITHUB_TOKEN", token);
Deno.exit(await main(["--repo", repo, ...Deno.args]));
