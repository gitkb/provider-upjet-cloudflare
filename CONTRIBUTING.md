# Contributing

Thank you for your interest in contributing to this project!

## Getting Started

1. Fork the repository
2. Create a feature branch from `main`
3. Make your changes
4. Run `make reviewable test` to verify
5. Submit a pull request

## Development

This provider is built with [Upjet](https://github.com/crossplane/upjet). To generate resources:

```bash
make generate
```

To build:

```bash
make build
```

## Code of Conduct

This project adheres to the [Apache 2.0 License](LICENSE).

## Maintainer E2E approval

Fork pull requests use the ordinary CI checks without privileged E2E credentials.
The `/test-examples` command only accepts open PRs whose head branch is in this
repository and a commenter with write or admin permission. After reviewing the
current internal PR commit, post:

```text
/test-examples="examples/cluster/zone,examples/cluster/dns" sha=<full 40-character PR head SHA>
```

Select YAML files or directories under `examples/` or `examples-generated/`.
Your selector order is preserved; files within each directory are sorted. The
full SHA is mandatory and must match the current PR head. If the PR changes,
review the new commit and post a new command with its SHA. The workflow tests
only the approved commit even if the branch moves while the job is queued.
Approved executions run one at a time across the repository because they share
cloud resources and cleanup. Up to 100 admitted requests can wait in the queue;
a new request does not cancel a running test. Status contexts include the logical
workflow run ID so separate approvals cannot overwrite each other. Retries
finish the original run's pending status instead of creating an orphaned check.
Forks must first go through the normal reviewed integration process before a
maintainer runs privileged E2E tests on an internal branch.

The authorization and status-reporting jobs use policy code from the trusted
workflow commit. The job executing the approved PR code has a read-only
repository token and does not retain Git checkout credentials. To run the
authorization regression tests locally:

```sh
node --test .github/scripts/e2e-policy.test.cjs
```

## Secret scanning

The `secrets` workflow scans all reachable Git history with a checksum-pinned
upstream Gitleaks CLI on a standard GitHub-hosted Ubuntu runner. It needs only
read access to this repository, so fork PRs do not need App credentials or a
private scanner module. Scan output is fully redacted, and shallow checkouts
are rejected.

Before scanning the repository, CI verifies that the same scanner detects a
synthetic credential that was committed and then deleted from a tiny fixture.
`.gitleaksignore` contains exact fingerprints for historical Go resource-kind
identifiers that matched the Cloudflare-key rule; it does not ignore their
whole files or disable that rule for new findings.
