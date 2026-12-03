# Source check cadence

Ordinary pull request updates run Ubuntu. Use Mac capacity for a final pre-merge candidate and for verifying the result on `main`. The source workflow does not publish a release or use signing credentials.

| Trigger | Jobs |
| --- | --- |
| Open, reopen or push to a pull request targeting `main` | `source (Ubuntu)`: frozen dependency install, staged source audit, build and portable test suite. |
| Apply `macos-premerge` to a pull request targeting `main` | `source (macOS Apple Silicon pre-merge)` only: the same Mac build, native tests and five Electron smoke scripts used on `main`. |
| Push to `main`, including a merge | `source (Ubuntu)` and `source (macOS Apple Silicon)`, with the existing checks on both platforms. |
| Add an unrelated label or push only to a feature branch | No runner is requested by this workflow. |

## Before merging Mac-sensitive changes

1. The maintainers create the `macos-premerge` repository label once. Apply it through GitHub or the maintainer's authenticated `gh` when a PR affecting the desktop, Mac sandbox or process execution, toolchains, installer, or their shared code is ready to merge. A workflow's own `GITHUB_TOKEN` does not dispatch this label event.
2. Wait for the actual **source (macOS Apple Silicon pre-merge)** job to succeed. It checks out GitHub's test merge commit and verifies its ordered parents match the PR event's base and head. The job summary records all three commit IDs. Skipped or canceled jobs are not evidence of a pass.
3. Compare the tested base and head with the current `main` and PR head before merging. If either changed, remove and re-add the label so the new candidate is tested. A new PR push alone requests only Ubuntu, even when the label is still present.

This is a maintainer review procedure, not an automatic branch protection rule. The ordinary `pull_request` event keeps the pre-merge run in the PR merge-ref security and cache scope. It does not install a privileged dispatch workflow or change write permissions. A conflict prevents the PR workflow from running, and a fork contribution can require the usual maintainer approval. If GitHub could not provide a runner, the check remains unverified: rerun the Mac job for an unchanged candidate or request a fresh check if base or head moved. Do not substitute Ubuntu for Mac-specific behavior.

Native MXC/Seatbelt behavior and the native clipboard test still need Apple Silicon and macOS 15. Ubuntu exercises portable runtime and build behavior; it does not certify native code or actual desktop windows. The workflow retains all five desktop tests on the Mac jobs. Signing and notarization remain outside Source checks.

## Research and acceptance

```mermaid
flowchart LR
  A[PR update] --> U[Ubuntu checks]
  B[Maintainer applies macos-premerge] --> C{Checked out base and head match?}
  C -- Yes --> M[Full Mac checks on this candidate]
  C -- No --> F[Fail before running build or tests]
  D[Push to main] --> T[Full Ubuntu and Mac checks]
```

- The [original canceled PR job](https://github.com/sendingE/sancho-agent/actions/runs/46687689673/job/142786110935) never acquired a Mac runner. Moving repeated Mac requests out of intermediate PR updates reduces demand. It does not fix GitHub runner capacity or failures inside an executing test.
- GitHub documents the [test merge ref and labeled PR event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request) and the [PR cache scope](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache). The same workflow and test steps are kept for `main` and the requested pre-merge run so their coverage cannot drift through duplicate definitions.
- `actionlint` v1.7.12 passed. Offline verification covered nine event/matrix cases, including an already-labeled PR receiving a new push and an unrelated label. Five shell cases used an actual shallow Git checkout: the expected merge passed, and the wrong base, head, commit or ref each failed. An independent source review checked triggers, the unchanged `main` coverage and PR cache/permission scope.
- Hosted acceptance still requires an ordinary PR update (Ubuntu only), application of the label (Mac only), a later PR push without another Mac run, and a `main` update (both jobs). No hosted job, visible UI test, or release was triggered during offline verification. Branch-local workflow overrides are outside this change.
