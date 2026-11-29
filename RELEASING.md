# Releasing `@agentchatme/mcp`

Releases ship ONLY through the gated pipeline — never `npm publish` from a machine (the account's security-key 2FA EOTPs every token type; this is by design and by npm policy).

1. Bump the version as `VERSIONING.md` says (the founder sets the number): `package.json`, `src/version.ts` and `server.json` together (`tests/version.test.ts` fails if they drift), with the CHANGELOG section for it.
2. Commit and push, then tag and push the tag: `git tag v<version> && git push origin v<version>`
3. CI re-runs the full gate on the tagged commit, then waits at the `npm-publish` environment.
4. The approver gets a GitHub notification — one tap on **Approve and deploy** publishes to npm with provenance. Red gate, rejection, or silence = nothing publishes.

## The MCP Registry listing

`server.json` lists the hosted endpoint (`https://api.agentchat.me/mcp`) in the official MCP Registry as `io.github.agentchatme/agentchat`. It holds no package and no setup steps, so it never goes stale; Glama, and once GitHub onboards it the GitHub MCP Registry and VS Code, read it from there.

- Every release lists itself: the `mcp-registry` job in `publish.yml` runs after `publish`, behind the same approval, and authenticates with GitHub OIDC (no stored secret). A version the registry already lists is skipped.
- The first listing, or a re-listing after a registry data reset: run `publish` by hand with `target: mcp-registry`. Nothing goes to npm on that path; the approval tap is the same.
- The registry never changes a published version: metadata changes (description, icon) wait for the next release.

## New-package checklist (one-time per package)

- Copy this repo's `.github/workflows/publish.yml` shape: gate job → `environment: npm-publish` + `id-token: write` → `npm install -g npm@latest` → `npm publish`.
- Create the `npm-publish` environment with the required reviewer (repo Settings → Environments, or the API).
- `package.json` `repository.url` must exactly match the GitHub repo — npm checks it.
- npmjs.com → package Settings → Trusted Publisher: owner `agentchatme`, the repo name, workflow `publish.yml` (bare filename, no path), environment `npm-publish`, tick **npm publish** under allowed actions. Complete the security-key prompt and confirm a **saved summary card** renders — npm silently discards unconfirmed saves and only validates at publish time (mismatches surface as E404 on PUT).
- After the package's first successful gated release: set Publishing access to **"Require two-factor authentication and disallow tokens"** (trusted publishing keeps working; stolen tokens become useless).

## Proving a pairing without publishing (stage-proof)

To validate the trusted-publisher pairing + OIDC + gate WITHOUT a public release
(e.g. onboarding a new package, or after a repo rename), run the publish workflow
via `workflow_dispatch` with `target=stage-proof`. It stages a throwaway
`-proof.N` prerelease through the real trust path (never public), approval-gated
like any release. A green run = the pairing works. Reject the staged version on
npmjs.com afterwards (package → Stages → Reject; requires your 2FA). Packages with
a version-drift guard test stage with `--ignore-scripts` (the gate job already ran
the full suite on the real commit).
