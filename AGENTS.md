# Agent guidance

This repository is an
[Atlassian Forge app](https://go.atlassian.com/forge).
Read `manifest.yml` before
changing modules, functions, scopes, or external permissions.
Prefer Forge's built-in authentication and storage to custom services;
check authorization when using app-level access.

Use **npm**, the package manager used by this repository's scripts and lockfile.

- During iteration, run `npm test -- path/to/relevant.test.ts`,
  substituting the test file that covers the change.
- Before handoff, run `npm run check` for the full check suite.

Review scope or egress changes before deploying;
do not deploy or install without approval.
