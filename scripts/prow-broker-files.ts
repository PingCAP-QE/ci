import { issue } from "./prow-broker.ts";

// A label_sync invocation can only use one installation. Keep each installation
// in its own file. The commenter needs one search and one ceiling across repos.
export async function prepare(
  groups: Record<string, string[]>,
  mint = issue,
  save = (path: string, token: string) =>
    Deno.writeTextFile(path, token, { createNew: true, mode: 0o444 }),
) {
  if (!groups || !Object.keys(groups).length) throw new Error("Missing groups");
  for (const [owner, names] of Object.entries(groups)) {
    if (
      !["pingcap", "tikv", "ti-community-infra"].includes(owner) ||
      !Array.isArray(names) || !names.length ||
      names.some((name) => typeof name !== "string" || !/^[\w.-]+$/.test(name))
    ) throw new Error("Invalid repository group");
    const token = await mint(
      owner + "/" + names[0],
      { issues: "write" },
      undefined,
      undefined,
      names,
    );
    await save("/tokens/" + owner, token);
  }
}

if (import.meta.main) {
  try {
    const raw = Deno.env.get("LIFECYCLE_REPOSITORIES");
    await prepare(
      raw === undefined ? JSON.parse(Deno.args[0]) : {
        "ti-community-infra": JSON.parse(raw),
      },
    );
  } catch {
    // Never include the private repository inventory or the response body.
    console.error("Failed to prepare scoped GitHub installation tokens");
    Deno.exit(1);
  }
}
