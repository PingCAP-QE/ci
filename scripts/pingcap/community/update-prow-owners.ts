import { issue, writer } from "../../prow-broker.ts";
import { parseArgs } from "jsr:@std/cli@1.0.17";
import { Octokit } from "https://esm.sh/@octokit/rest@21.1.1?dts";
import { CommunityParser } from "./community-parser.ts";
import { RepoUpdater } from "./prow-owners-updater.ts";

interface cliArgs {
  inputs: string[];
  owner: string;
  draft: boolean;
  force: boolean; // force create owners if not existed.
  filterMode: boolean;
  only_repo?: {
    repo: string;
    branch?: string;
  };
}

async function main(
  { inputs, owner, draft, force, filterMode, only_repo }: cliArgs,
) {
  const owners = await CommunityParser.GetAllOwners(inputs);

  // Review membership changes alongside broker grants. Archived repositories
  // cannot accept PRs. Fail on new targets rather than silently skipping them.
  const archived: Record<string, string[]> = {
    "pingcap": [
      "check",
      "dm",
      "docs-appdev",
      "docs-dm",
      "errcode",
      "fn",
      "sqlalchemy-tidb",
      "tidb-dev-guide",
      "tispark",
      "tispark-test",
      "tispark-test-data",
      "tiunimanager",
      "tiunimanager-ui",
    ],
    "tikv": ["bytes", "client-cpp", "client-validator", "tikv-operator"],
  };
  const destinations: Record<string, string[]> = {
    "pingcap": [
      "advanced-statefulset",
      "badger",
      "django-tidb",
      "docs",
      "docs-cn",
      "docs-tidb-operator",
      "errors",
      "failpoint",
      "kvproto",
      "log",
      "sysutil",
      "tidb",
      "tidb-binlog",
      "tidb-dashboard",
      "tidb-operator",
      "tidb-tools",
      "tiflash",
      "tiflow",
      "tipb",
    ],
    "tikv": [
      "agatedb",
      "async-speed-limit",
      "client-c",
      "client-go",
      "client-java",
      "client-node",
      "client-py",
      "client-rust",
      "copr-test",
      "crc64fast",
      "crossbeam",
      "fail-rs",
      "grpc-rs",
      "importer",
      "jemalloc",
      "jemallocator",
      "jepsen-test",
      "match-template",
      "minitrace-go",
      "minitrace-rust",
      "minstant",
      "mock-tikv",
      "mur3",
      "pd",
      "pprof-rs",
      "procinfo-rs",
      "protobuf-build",
      "raft-engine",
      "rfcs",
      "rocksdb",
      "rusoto",
      "rust-rocksdb",
      "sig-transaction",
      "sysinfo",
      "terraform-tikv-bench",
      "tikv",
      "tikv.github.io",
      "titan",
      "tlaplus-specs",
      "website",
      "yatp",
    ],
  };

  // filter by repo
  const filtered = Object.entries(owners).filter(([repository]) => {
    return !(
      // skip for repo in other ORG.
      repository.includes("/") || archived[owner]?.includes(repository) ||
      // skip if not same with the only repo name.
      (only_repo && only_repo.repo !== repository)
    );
  });

  // Create or update the `OWNERS` files in each repository.
  await Promise.all(filtered.map(async ([repository, ownersMap], index) => {
    // Introduce a delay between API requests to avoid rate limit errors
    const delay = 5000 * index; // Adjust the delay time according to your needs
    await new Promise((resolve) => setTimeout(resolve, delay));

    console.debug(`🫧 prepare update for repo: ${owner}/${repository}`);
    if (!destinations[owner]?.includes(repository)) {
      throw new Error("Unreviewed OWNERS destination: " + repository);
    }
    const octokit = new Octokit({
      auth: await issue(owner + "/" + repository, writer),
    });
    // get the base ref for create PR.
    const baseRef = await (async () => {
      if (only_repo && only_repo.repo && only_repo.branch) {
        return only_repo.branch;
      }

      // Get the default branch of the repository
      const { data: repo } = await octokit.rest.repos.get({
        owner,
        repo: repository,
      });
      return repo?.default_branch || "main";
    })();

    const repoUpdater = new RepoUpdater(octokit, owner, repository, baseRef);
    await repoUpdater.Update(
      ownersMap,
      draft,
      force,
      filterMode,
    );
  }));
}

// Execute the main function
/**
 * ---------entry----------------
 * ****** CLI args **************
 * --input <team membership.json path>
 * --owner <github ORG>
 * --only_repo.repo  optional only repo name
 * --only_repo.branch  optional only repo branch
 * --force optional.
 * --filterMode when true, update with filter mode.
 * --draft when true, create a draft PR
 */
const args = parseArgs<cliArgs>(Deno.args, {
  collect: ["inputs"] as never[],
});
await main(args);
Deno.exit(0);
