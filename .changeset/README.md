# Changesets

This repo uses [Changesets](https://github.com/changesets/changesets) to track
version bumps and generate changelogs for the published packages.

## When to add a changeset

Add one to every pull request that changes a published package
(`@soofi-xyz/chat-state-dynamodb` or `@soofi-xyz/chat-state-dynamodb-cdk`).

```bash
pnpm changeset
```

Pick the affected packages, choose `patch` / `minor` / `major`, and describe the
change in one or two sentences. Commit the generated file under `.changeset/`
alongside your code changes.

## Release flow

1. PRs with changesets merge into `main`.
2. The `Release` workflow opens (or updates) a `chore(release): version packages`
   PR that bumps versions and writes `CHANGELOG.md` for each affected package.
3. Merging that PR triggers the workflow again; it publishes to npm via OIDC
   Trusted Publishing and then smoke-tests the installed tarballs.
4. No npm tokens are used. Publishes are signed with provenance automatically.
