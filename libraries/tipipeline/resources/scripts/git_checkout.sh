#!/usr/bin/env bash
#
# One repository checkout, driven by TIPIPELINE_CHECKOUT_* environment variables.
#
# The caller (prow.groovy) validates every value and renders nothing: the shell
# lives here so it can be reviewed, syntax-checked and run on its own, and so
# every quote around a remote, a refspec or a ref is in one place.
#
# Required:
#   TIPIPELINE_CHECKOUT_REMOTE   remote URL
#   TIPIPELINE_CHECKOUT_FETCH    newline-separated refspecs
#
# Optional:
#   TIPIPELINE_CHECKOUT_TIMEOUT  fetch timeout in minutes (default 5)
#   TIPIPELINE_CHECKOUT_BRANCH   branch to check out as a local branch
#   TIPIPELINE_CHECKOUT_REF      ref or commit to check out detached
#   TIPIPELINE_CHECKOUT_SHA      base commit to check out after the ref
#   TIPIPELINE_CHECKOUT_MERGE_SHAS  space-separated commits to merge
#   TIPIPELINE_CHECKOUT_MERGES      newline-separated "remote<TAB>refspec<TAB>ref"
#   TIPIPELINE_CHECKOUT_SENTINEL    keep the refs directory non-empty (default 1)
#
# The branch form never lets `git checkout` guess. A stale local branch, a tag
# and a tracked file can all carry the requested name: the first would check out
# an old commit after the remote deleted the branch, and the last one succeeds
# without moving HEAD at all.
set -e

remote=${TIPIPELINE_CHECKOUT_REMOTE:?the checkout needs a remote url}
fetch_specs=${TIPIPELINE_CHECKOUT_FETCH:?the checkout needs at least one refspec}
timeout_minutes=${TIPIPELINE_CHECKOUT_TIMEOUT:-5}
branch=${TIPIPELINE_CHECKOUT_BRANCH:-}
ref=${TIPIPELINE_CHECKOUT_REF:-}
base_sha=${TIPIPELINE_CHECKOUT_SHA:-}
merge_shas=${TIPIPELINE_CHECKOUT_MERGE_SHAS:-}
merges=${TIPIPELINE_CHECKOUT_MERGES:-}
sentinel=${TIPIPELINE_CHECKOUT_SENTINEL:-1}

# Discard local execution settings before even the first Git operation. A
# submodule uses a gitfile pointing into its parent, not a standalone cache.
if [ -L .git ]; then
    echo "Refusing a symlinked .git directory" >&2
    exit 1
fi
if [ -d .git ]; then
    rm -rf -- .git/hooks .git/info .git/config .git/config.worktree
fi
# Cover gitfiles and hooks inherited from templates or global configuration.
export GIT_CONFIG_PARAMETERS="${GIT_CONFIG_PARAMETERS:+${GIT_CONFIG_PARAMETERS} }'core.hooksPath=/dev/null'"

git --version
git init
git rev-parse --resolve-git-dir .git

git config --global user.email "ti-chi-bot@ci" && git config --global user.name "TiChiBot"
git config remote.origin.url "$remote"
git config core.sparsecheckout true

# reset & clean (worktree only)
git reset --hard
git clean -ffdx

# Prune stale PR refs from previous cached runs. These refs keep old PR commits
# reachable and make the cached .git grow run by run.
git for-each-ref --format='%(refname)' 'refs/remotes/origin/pr/' | xargs -r -n 1 -I {} git update-ref -d "{}" || true

# Fetch the requested refspecs. Each one is passed as its own argument and the
# caller validated it, so a wildcard cannot be expanded by this shell.
refspec_args=()
while IFS= read -r refspec; do
    [ -n "$refspec" ] || continue
    refspec_args+=("$refspec")
done <<< "$fetch_specs"
timeout "${timeout_minutes}m" git fetch --force --verbose --prune --prune-tags -- "$remote" "${refspec_args[@]}"

# Check out the requested reference.
if [ -n "$branch" ]; then
    if git show-ref --verify --quiet "refs/remotes/origin/$branch"; then
        git checkout -B "$branch" "refs/remotes/origin/$branch"
    elif git rev-parse --verify --quiet "refs/tags/$branch^{commit}" >/dev/null; then
        git checkout -f "refs/tags/$branch"
    else
        echo "ERROR: '$branch' is not a branch or tag that was fetched" >&2
        exit 1
    fi
elif [ -n "$ref" ]; then
    if ! git rev-parse --verify --quiet "$ref^{commit}" >/dev/null; then
        echo "ERROR: '$ref' was not fetched" >&2
        exit 1
    fi
    git checkout -f "$ref"
else
    echo "ERROR: the checkout spec carries no branch and no ref" >&2
    exit 1
fi

if [ -n "$base_sha" ]; then
    echo "🚧 Checkouting to base SHA:$base_sha..."
    if ! git cat-file -e "$base_sha^{commit}" 2>/dev/null; then
        echo "ERROR: '$base_sha' is not in the fetched history" >&2
        exit 1
    fi
    git checkout "$base_sha"
    echo "✅ Checked. 🎉"
fi

echo "🧾 HEAD info:"
git rev-parse 'HEAD^{commit}'
git log -n 3 --oneline

# Merge the commits the fetch already brought in (the JOB_SPEC pre-merge).
if [ -n "$merge_shas" ]; then
    echo "🚧 Pre-merge heads of pull requests to base SHA:${base_sha} ..."
    # shellcheck disable=SC2086 # a validated, space-separated list of commits
    git merge --no-edit $merge_shas
    echo "🧾 Pre-merged result:"
    git rev-parse 'HEAD^{commit}'
    git log -n 3 --oneline
    echo "✅ Pre merged 🎉"
fi

# Merge refs in order, fetching each one that did not come with the main fetch
# (a pinned pull request, another repository's branch).
if [ -n "$merges" ]; then
    while IFS= read -r merge_line; do
        # Bash treats tab as IFS whitespace and drops leading empty fields.
        merge_remote=${merge_line%%$'\t'*}
        merge_rest=${merge_line#*$'\t'}
        merge_refspec=${merge_rest%%$'\t'*}
        merge_ref=${merge_rest#*$'\t'}
        [ -n "$merge_ref" ] || continue
        if [ -n "$merge_refspec" ]; then
            timeout "${timeout_minutes}m" git fetch --force --prune --prune-tags -- \
                "${merge_remote:-$remote}" "$merge_refspec"
        fi
        echo "🔀 Merge $merge_ref"
        git merge "$merge_ref" --no-edit --no-ff || {
            echo "ERROR: Merge conflict detected. Exiting with error."
            exit 1
        }
        echo "🧾 Merge result:"
        git rev-parse 'HEAD^{commit}'
        git log -n 3 --oneline
    done <<< "$merges"
fi

git clean -ffdx

# Git maintenance to keep cached workspaces bounded in size. Also run gc in
# submodules if present (the workspace cache includes them).
(
    git reflog expire --expire=now --all || true
    git gc --prune=now || true
    if [ -f .gitmodules ]; then
        git submodule foreach --recursive '
            git reflog expire --expire=now --all || true
            git gc --prune=now || true
        ' || true
    fi
) >/dev/null 2>&1 || true

if [ "$sentinel" = "1" ]; then
    # Jenkins `stash` archives only files, so an empty directory is dropped.
    # `git gc` packs all refs and leaves the refs directory empty; without any
    # file in it, a workspace restored via `unstash` is not recognized as a
    # valid git repository, and git commands fall back to an ancestor repository
    # (e.g. the CI checkout at the workspace root). Keep a sentinel so a
    # transferred git directory stays valid. Resolve the real git dir because
    # `.git` is a file for submodule/worktree checkouts
    # (e.g. tidb/pkg/extension/enterprise).
    refs_dir="$(git rev-parse --git-path refs)"
    mkdir -p "$refs_dir"
    touch "$refs_dir/.keep"
fi

echo "✅ ~~~~~All done.~~~~~~"
