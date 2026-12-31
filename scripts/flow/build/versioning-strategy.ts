import * as semver from "jsr:@std/semver@1.0.4";
import { parseArgs } from "jsr:@std/cli@1.0.14/parse-args";

interface builtControl {
  // tell the build system what version we should name for release.
  releaseVersion: string;
  // tell the build system what git tag we should create for building.
  newGitTag?: string | null;
}

/**
 * Determine if the given branch is a hotfix branch.
 * @param {string} branch - The branch name to check.
 * @returns {boolean} True if the branch is a hotfix branch, false otherwise.
 */
function isHotfixBranch(branch: string): boolean {
  return /\brelease-[0-9]+[.][0-9]+[.][0-9]+-release[.][0-9]+-[0-9]{8}\b/.test(
    branch,
  );
}

function isNextgenReleaseBranch(branch: string): boolean {
  return /\brelease-nextgen-(\d{6}|\d{8}|\d+\.\d+\.\d+-\d{8})\b/.test(branch);
}

/**
 * Determine if the given branch is a release branch.
 * @param {string} branch - The branch name to check.
 * @returns {boolean} True if the branch is a release branch, false otherwise.
 */
function isReleaseBranch(branch: string): boolean {
  // Exclude hotfix branches explicitly
  if (isHotfixBranch(branch)) {
    return false;
  }
  const standardRelease =
    /\b(?:feature\/)?release-[0-9]+[.][0-9]+(?:-beta\.[0-9]+)?(?![\/.-])(?!-[0-9]{8}-v[0-9]+[.][0-9]+[.][0-9]+)/
      .test(
        branch,
      );
  const nextgenRelease = isNextgenReleaseBranch(branch);
  return standardRelease || nextgenRelease;
}

/**
 * Determine if the given version is a GA version.
 * @param {string} version - The version to check.
 * @returns {boolean} true if the version is a GA version, false otherwise.
 */
function isGaVer(version: semver.SemVer): boolean {
  if (!version.prerelease || version.prerelease.length === 0) {
    return true;
  }

  if (version.prerelease.length === 1 && version.prerelease[0] == "fips") {
    return true;
  }

  return false;
}

/**
 * The version a build may report when its checkout resolves to a released
 * version but the tag itself did not trigger the build — a branch cut from a
 * release or hotfix tag, for example.
 *
 * Bumping to the next patch with a `pre` prerelease keeps the build published as
 * a candidate. No git tag is created: fabricating `vX.Y.(Z+1)` in the worktree
 * would make the following steps treat the build as an official tag build.
 */
function candidateVersion(rv: semver.SemVer): builtControl {
  return {
    releaseVersion: `v${rv.major}.${rv.minor}.${rv.patch + 1}-pre`,
  };
}

/**
 * Computes the release version and new git tag based on the raw version and commit branches.
 * @param {string} rawVersion The raw version string.
 * @param {string[]} commitInBranches The branches the commit is in.
 * @param {string} gitRef Fully qualified ref supplied only by a tag-create route.
 * @returns {builtControl} The computed release version and new git tag.
 */
export function compute(
  rawVersion: string,
  commitInBranches: string[],
  gitRef: string = "",
): builtControl {
  const normalizedRawVersion = rawVersion.trim();
  const rv = semver.parse(normalizedRawVersion);
  // Check GA and FIPS before the nextgen shortcut. A commit may carry
  // several tags, so a different tag on that commit cannot authorize this one.
  if (isGaVer(rv)) {
    if (gitRef !== `refs/tags/${normalizedRawVersion}`) {
      return candidateVersion(rv);
    }
    return { releaseVersion: "v" + semver.format(rv) };
  }

  const hasNextgenReleaseBranch = commitInBranches.some(isNextgenReleaseBranch);
  if (
    hasNextgenReleaseBranch &&
    /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9]+-g[0-9a-f]+)?(?:-dirty)?$/.test(
      normalizedRawVersion,
    )
  ) {
    console.info(
      "Keep calendar-semver nextgen version on release-nextgen branches:",
      normalizedRawVersion,
    );
    return { releaseVersion: normalizedRawVersion };
  }

  // Check if the current branch is a release branch.
  if (!commitInBranches.some(isReleaseBranch)) {
    console.info("Current commit is not contained in any release branches.");

    // Check for hotfix branch
    const hotfixBranch = commitInBranches.find(isHotfixBranch);
    if (hotfixBranch) {
      console.info("Current commit is in a hotfix branch.");
      return { releaseVersion: "v" + semver.format(rv) };
    }

    // Check for feature branch
    const featureBranch = commitInBranches.find((b) =>
      /\bfeature\/[\w.-]+$/.test(b)
    );
    if (featureBranch) {
      // Check if the current version is a hotfix tag (format: YYYYMMDD-shortcommit)
      const hasHotfixTag = rv.prerelease &&
        rv.prerelease.length === 1 &&
        /^\d{8}-[0-9a-f]+$/.test(rv.prerelease[0].toString());

      if (hasHotfixTag) {
        console.info("Current commit is in a feature branch with hotfix tag.");
        return { releaseVersion: "v" + semver.format(rv) };
      }

      console.info("Current commit is in a feature branch.");
      // Extract feature name, replace '/' with '.' for version/tag
      const suffix = featureBranch
        .replace(/.*\bfeature\//, "feature/")
        .replaceAll("/", ".")
        // normalize underscores to dashes to match expected version/tag format
        // NOTE: keep '-' as-is (do not convert to '.') because tests expect dashes to remain.
        .replaceAll("_", "-");
      // Construct feature version, ignoring any existing prerelease (e.g., alpha, beta)
      const featureVersion = `v${rv.major}.${rv.minor}.${rv.patch}-${suffix}`;
      return {
        releaseVersion: featureVersion,
        newGitTag: featureVersion,
      };
    }

    return { releaseVersion: "v" + semver.format(rv) };
  }

  const preRelease = (rv.prerelease || []).join(".");
  let newGitTag = undefined;
  if (preRelease.startsWith("alpha")) {
    newGitTag = `v${rv.major}.${rv.minor}.${rv.patch}`;
    rv.prerelease = ["pre"];
  } else if (rv.prerelease![0] == "beta") {
    if (
      rv.prerelease!.length > 2 &&
      rv.prerelease![2].toString().startsWith("pre")
    ) {
      // for: v1.1.1-beta.0.pre | v1.1.1-beta.0.pre-2-g1234567
      newGitTag = `v${rv.major}.${rv.minor}.${rv.patch}-${
        rv.prerelease?.slice(0, 2).join(".")
      }`;
      // v1.1.1-beta.0.pre-2-g1234567 => v1.1.1-beta.0.pre
      rv.prerelease = rv.prerelease!.slice(0, 2);
      rv.prerelease.push("pre");
    } else {
      console.warn("I will do nothing for this beta version:", rawVersion);
    }
  } else if (rv.prerelease![0] == "rc") {
    if (
      rv.prerelease!.length == 2 &&
      typeof rv.prerelease![1] === "string"
    ) {
      console.info("Now i will increase the rc number.");
      const rcIndexStr = rv.prerelease![1].toString().split("-")[0];
      const newRCIndex = parseInt(rcIndexStr) + 1;
      newGitTag = `v${rv.major}.${rv.minor}.${rv.patch}-${
        rv.prerelease![0]
      }.${newRCIndex}`;
      rv.prerelease = [rv.prerelease![0], newRCIndex, "pre"];
    } else if (
      rv.prerelease!.length > 2 &&
      rv.prerelease![2].toString().startsWith("pre")
    ) {
      // for: v1.1.1-rc.0.pre | v1.1.1-rc.0.pre-2-g1234567
      newGitTag = `v${rv.major}.${rv.minor}.${rv.patch}-${
        rv.prerelease?.slice(0, 2).join(".")
      }`;
      // v1.1.1-beta.0.pre-2-g1234567 => v1.1.1-beta.0.pre
      rv.prerelease = rv.prerelease!.slice(0, 2);
      rv.prerelease.push("pre");
    } else {
      console.warn("I will do nothing for this rc version:", rawVersion);
    }
  } else if (preRelease.startsWith("nextgen")) {
    console.info("I will do nothing for this nextgen version:", rawVersion);
  } else if (preRelease.startsWith("release")) {
    // if preRelease is exactly "release.<number>", do nothing
    if (/^release[.][0-9]+$/.test(preRelease)) {
      console.info("I will do nothing for this release version:", rawVersion);
    } else {
      newGitTag = `v${rv.major}.${rv.minor}.${rv.patch}`;
      rv.prerelease = ["pre"];
    }
  } else if (preRelease.startsWith("pre")) {
    newGitTag = `v${rv.major}.${rv.minor}.${rv.patch}`;
    rv.prerelease = ["pre"];
  } else {
    // Handle the case where there are new commits after a GA tag
    newGitTag = `v${rv.major}.${rv.minor}.${rv.patch + 1}`;
    rv.patch++;
    rv.prerelease = ["pre"];
  }

  if (newGitTag) {
    console.info(`Computed new tag: ${newGitTag}`);
  }

  return { releaseVersion: "v" + semver.format(rv), newGitTag };
}

/**
 * Main function to execute the versioning strategy.
 */
function main() {
  const flags = parseArgs(Deno.args, {
    string: [
      "git_version",
      "git_version_file",
      "contain_branches",
      "contain_branches_file",
      "git_ref",
      "git_refspec",
      "save_release_version_file",
      "save_build_git_tag_file",
    ],
    default: {
      save_release_version_file: "release_version.txt",
      save_build_git_tag_file: "build_git_tag.txt",
    },
  });

  // check the flags
  const argsValid = (flags["git_version"] || flags["git_version_file"]) &&
    (flags["contain_branches"] || flags["contain_branches_file"]);

  if (!argsValid) {
    console.error("Invalid arguments");
    // print help message
    console.error(`
      Usage: deno run versioning-strategy.ts --git_version=<version> --contain_branches=<branch>
      Options:
        --git_version=<version>         The current git version
        --git_version_file=<file>       The file containing the current git version
        --contain_branches=<branch>     The branch to contain
        --contain_branches_file=<file>  The file containing the branches to contain
        --git_ref=<ref>                 Checkout name (bare name for tags)
        --git_refspec=<refspec>         Fetch refspec from the trigger
        --save_release_version_file=<file>  The file to save the release version (default: release_version.txt)
        --save_build_git_tag_file=<file>    The file to save the build git tag (default: build_git_tag.txt)
    `);
    Deno.exit(1);
  }

  const rawVersion = flags.git_version ||
    Deno.readTextFileSync(flags.git_version_file!);
  const currentBranch = flags.contain_branches ||
    Deno.readTextFileSync(flags.contain_branches_file!);
  // Single-platform tag builds fetch just the tag. Shared tag builds
  // also fetch all branches for branch containment checks.
  const tag = `refs/tags/${flags.git_ref}`;
  const tagSpec = `+${tag}:${tag}`;
  const isTag = flags.git_refspec === tagSpec ||
    flags.git_refspec === `+refs/heads/*:refs/heads/* ${tagSpec}`;
  const ret = compute(
    rawVersion,
    currentBranch.split("\n"),
    isTag ? tag : "",
  );

  // Save results for next step
  Deno.writeTextFileSync(flags.save_release_version_file, ret.releaseVersion);
  if (ret.newGitTag) {
    Deno.writeTextFileSync(flags.save_build_git_tag_file, ret.newGitTag);
  }
}

if (import.meta.main) {
  main();
}
