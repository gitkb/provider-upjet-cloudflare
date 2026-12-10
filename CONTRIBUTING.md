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

## Privileged E2E availability

**Privileged E2E execution is intentionally unavailable while this repository is
public.** Ordinary pull-request CI remains available without E2E credentials.
The public privileged workflow must remain disabled; comments do not trigger it
or receive a policy response while it is disabled. If the workflow is enabled
and receives a `/test-examples` request, its policy rejects public execution with
a private-executor-required message, even for same-repository branches and
maintainer comments. Public workflow concurrency
groups are scheduling controls and cannot isolate privileged jobs from fork
workflows. A separately reviewed private executor is required before restoring
public-repository maintainer E2E testing. That executor must accept only trusted
workflows and use separately controlled credentials.

The retained private-only path verifies the repository's live API identity,
`private: true`, and `visibility: private`; missing or inconsistent privacy is
denied. Its downstream status and execution jobs also require a private event
and a validated private admission output, so old admission outputs cannot opt a
public repository into execution.

For an approved private executor, a commenter with write or admin permission
must review an open internal PR and name its exact current head:

```text
/test-examples="examples/cluster/zone,examples/cluster/dns" sha=<full 40-character PR head SHA>
```

Selectors must be files or directories under `examples/` or `examples-generated/`.
Selector order is preserved; files within a directory are sorted. Forks and
changed PR heads are denied. Execution checks out only the approved SHA, with a
read-only repository token and no persisted Git credentials.

The private execution path serializes cloud operations and retains the base
360-minute overall job budget for testing and cleanup. Trusted status jobs
serialize their ownership checks and publish one status per SHA and ordered
selection. A newer workflow run supersedes older approvals; late older reports
cannot replace its result, and a result-only retry finishes the existing status.
These controls do not enable public-repository privileged execution.

Run the policy regression tests locally with:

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
synthetic credential that was committed and then deleted, plus one introduced
only while resolving a merge conflict and subsequently deleted. Clean ordinary
and merge histories must pass. Merge patches are explicitly included with
`--log-opts='--all -m'`.
`.gitleaksignore` contains exact fingerprints for historical Go resource-kind
identifiers that matched the Cloudflare-key rule; it does not ignore their
whole files or disable that rule for new findings.
