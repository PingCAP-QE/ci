# Guides

Welcome to the guides section of our CI repository. This directory contains documentation that provides step-by-step instructions for common tasks and procedures related to our CI/CD processes.

## Available Guides

### CI/CD

- [CI](./CI.md) - Comprehensive guide to PingCAP's CI system, including how to locate pipelines for specific repositories, modify and test pipelines, and the workflow for deploying changes from staging to production environments
- [Docker Build](./docker-build.md) - Instructions for building Docker images for PingCAP components from source code, with references to Dockerfile locations for different repositories
- [Bazel Workspace Preparation](./bazel-workspace-preparation.md) - How to use the shared bazel workspace helpers (`bazel.prepareWorkspace()`), the `CI_CLOUD_ENV`/`envConfig` multi-cloud cache configuration, and how to onboard a new cloud
- [Tekton Trigger CEL](./tekton/trigger-CEL.md) - Guide for writing safe, maintainable Common Expression Language (CEL) expressions in Tekton Trigger interceptors (filters and overlays), including regex patterns, JSON parsing, extraction, and validation best practices
- [Prow Pod Timeouts](./prow-pod-timeouts.md) - Guide to Prow's pod lifecycle timeouts (`pod_pending_timeout` and friends), how to override them per job via `decoration_config`, and how to diagnose slow-clone "Pod pending timeout" failures
- [Jenkins Job Folder Layout](./jenkins-job-folder-layout.md) - The one-folder-per-job layout for Jenkins jobs: file names, reference rules, and how to add or modify a job
- [Jenkins Job Folder Migration Runbook](./jenkins-job-folder-migration-runbook.md) - How to migrate the remaining legacy Jenkins jobs to the one-folder-per-job layout and retire the legacy trees
- [TiCDC Integration Test Binaries](./ticdc-integration-test-binaries.md) - Where `cdc`, `cdc.test`, the consumer binaries and `oauth2-server` come from in the TiCDC integration jobs, which branch builds or borrows the unified consumer, and how its digest-keyed cache behaves

### Development Workflow

- [Job and Pipeline Change Governance](./job-change-governance.md) - The lifecycle for proposing, planning, implementing, verifying and promoting a CI job/pipeline change, plus the three-layer consistency rule and review checklist
- [Branch Support and EOL Governance](./branch-support-and-eol.md) - How supported `release-X.Y` branches are added, synced and retired across `prow-jobs/` and `jenkins/jobs/`, including hotfix and EOL control hooks
- [Jenkins Job Folder Layout](./jenkins-job-folder-layout.md) - The one-folder-per-job layout under `jenkins/jobs/` (`dsl.groovy`, `Jenkinsfile`, `pod.yaml` / `pod-<purpose>.yaml`), reference rules and how to add or change a job
- [Jenkins Job Folder Migration Runbook](./jenkins-job-folder-migration-runbook.md) - How to migrate legacy `jobs/` + `pipelines/` slices to the job-folder layout
- [Cherry-Pick Pull Request](./cherry-pick-pull-request.md) - How to cherry-pick changes from one pull request to another branch using our helper script, with step-by-step instructions and conflict resolution guidance

### Testing

- [Testing Library Code](./testing-library-code.md) - How to write and run unit tests for Jenkins shared library functions (pure functions) locally using Groovy and JUnit 4, with table-driven test style

### Reference

- [FAQ](./FAQ.md) - Frequently Asked Questions about our CI/CD infrastructure, covering topics such as pipeline troubleshooting, Prow bot usage, and CLA/DCO issues

## Contributing

If you'd like to add a new guide:

1. Create a new Markdown file in this directory with a descriptive name
2. Follow the established format and style of existing guides
3. Include clear step-by-step instructions with examples
4. Add a link to your new guide in this README

## Guide Format Recommendations

When writing guides, please consider the following structure:

1. **Introduction** - Briefly explain what the guide is about and why it's useful
2. **Prerequisites** - List any requirements or setup needed
3. **Step-by-Step Instructions** - Clear, numbered steps to complete the task
4. **Examples** - Provide practical examples to illustrate the process
5. **Troubleshooting** - Common issues and their solutions (if applicable)
6. **See Also** - Links to related guides or documentation

## Updating Guides

If you find outdated information or errors in any guide, please submit a pull request with your improvements.
