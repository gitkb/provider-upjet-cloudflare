# Releasing this fork

`gitkb/provider-upjet-cloudflare` is a fork of [`wildbitca/provider-upjet-cloudflare`](https://github.com/wildbitca/provider-upjet-cloudflare). The fork carries changes upstream has not taken (for example Worker artifacts and the Terraform provider 5.30.0 upgrade) and publishes its own packages from its own `main`. Upstream's release workflows (`publish.yml`, `tag.yaml`) are removed here: they push to upstream's Upbound registry with upstream's credentials and cannot run in this repository. Upstream changes are still taken by merging upstream tags or branches into a pull request against `main`.

## What is published

- The Workers, Zero Trust and Connectivity sub-provider packages (`workers`, `zero`, `connectivity`). To publish another group, add it to the matrix in `.github/workflows/publish-packages.yml`.
- Each package is pushed to two registries, under one repository each: `065328823520.dkr.ecr.us-east-2.amazonaws.com/gitkb/provider-upjet-cloudflare` and `ghcr.io/gitkb/provider-upjet-cloudflare`. The tag is `<group>-<version>`, for example `workers-v2.0.3-gitkb.1`.
- The packages still depend on upstream's family package (`xpkg.upbound.io/wildbitca/provider-family-cloudflare`, version `>= v0.4.2`), which provides the shared `ProviderConfig`. This fork does not publish a family package.
- Publishing only adds tags. A tag that already exists is kept as it is, and no workflow here deletes, untags or expires a package.

## Version scheme

A release version is `v<upstream version>-gitkb.<n>`: the upstream release the fork's `main` is based on, then a fork release counter that starts at 1 and counts up until `main` takes a newer upstream release. `main` is based on upstream `v2.0.3`, so its first release is `v2.0.3-gitkb.1`; after `main` takes a newer upstream release, for example `v2.0.4`, the next one is `v2.0.4-gitkb.1`.

Upstream's tags are plain `v<major>.<minor>.<patch>` and it has no reason to use a `-gitkb.` suffix, so a fork release does not collide with an upstream tag, and the name says which upstream release it contains. It is valid semver, and the versions of the fork order correctly among themselves (`v2.0.3-gitkb.2` is newer than `v2.0.3-gitkb.1`, `v2.0.4-gitkb.1` newer than both). Semver counts the `-gitkb.<n>` suffix as a pre-release, so a fork release sorts below the upstream release of the same number; that only matters to a semver range that mixes upstream and fork packages, and those live in different registries. Git tags must start with `v` because the AWS role that publishes to ECR trusts tags matching `refs/tags/v*`.

## Cutting a release

1. Open a pull request against `main` that moves the `[Unreleased]` notes in `CHANGELOG.md` under a heading for the new version, and merge it.
2. Tag that commit of `main` and push the tag: `git tag -a v2.0.3-gitkb.1 -m "v2.0.3-gitkb.1" <commit> && git push origin v2.0.3-gitkb.1`.
3. The `Release provider packages` workflow (`.github/workflows/release.yml`) refuses a tag that is not `v<major>.<minor>.<patch>-gitkb.<n>` or whose commit is not on `main`, then builds and publishes each package. Its run summary lists every `repository:tag@sha256:digest`; pin those digests in GitOps.

## Candidate packages

Every pull request from a branch of this repository publishes candidate packages tagged `<group>-pr-<head sha>` (`.github/workflows/candidate-packages.yml`), so a change can be installed before it is merged. Candidates use the same build and publish steps as releases (`.github/workflows/publish-packages.yml`).
