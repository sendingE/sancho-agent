# Embedded workspace backup activity

When an embedded `AgentLoop` uses an in-memory or custom journal, Sancho protects a backup-enabled workspace while that loop is open. It also protects existing backups if capture has since been disabled. For example, if an embedded loop is running against a project whose last snapshot was made 16 days ago, a separate Sancho instance using the same data directory skips that project. Once the loop has closed, a new cleanup preview can apply the normal retention rules.

The CLI/TUI and desktop normally use a `FileEventJournal` in the same data directory as their backups. That existing lease is unchanged and not duplicated. An embedded loop with a journal in another location or custom lease lifecycle uses the backup data directory for its own workspace lease. Different data directories are independent.

```mermaid
flowchart TD
  A[Initialize or admit new work] --> B{Existing file lease for backup home?}
  B -- Yes --> C[Keep the existing lease]
  B -- No --> D{Existing backup data or capture enabled?}
  D -- No --> E[Proceed without persisting a lease]
  D -- Yes --> F[Publish workspace lease under the maintenance lock]
  F -- Failed --> G[Report a retryable error before admitting work]
  F -- Acquired --> H[Proceed; keep lease through queued and background work]
  H --> I{Disposal or host exit}
  I -- Safe disposal --> J[Stop work and remove lease]
  I -- Stop failed --> K[Keep lease while owner remains alive]
  I -- Host exited --> L[Cleanup ignores dead owner]
```

The owner record uses the existing storage lease format (`pid` and canonical workspace) in a unique scope. It creates no transcript or fake session, and older backup-cleanup code that reads workspace-bearing leases can already see it. The existing temporary-file cleanup can reclaim expired records of dead owners. The same-instance manual cleanup exception checks for running turns, queue entries, compactions and background programs before exempting that one lease. A second embedded owner, including one in the same process, still protects the project.

Coordination uses the existing lock timeout. If lease publication fails for a backup-relevant workspace, Sancho reports a retryable error before accepting new work, or before dispatching a mutating call if backups first became relevant during a turn. A snapshot failure after coordination still warns and lets the requested work proceed. A non-Git workspace with no backup and no explicit opt-in creates no lease files. External changes to backup settings or repository status are observed at the next admission or approved mutating call; there is no background watcher. Disposal calls the existing all-owned-process stop operation once; if it rejects or the sandbox still reports a running process, the lease stays. A detached program surviving its owner, or a custom sandbox that does not truthfully report shutdown or process state, cannot be tracked by a PID lease. Unrelated processes modifying files and backup directories directly are outside this coordination contract.

## Research and decisions

| Reference | Relevant boundary | Sancho decision |
| --- | --- | --- |
| Claude Code | [Checkpoint documentation](https://code.claude.com/docs/en/checkpointing) describes file edits in the conversation; it does not establish embedded workspace ownership under cleanup. | Do not tie workspace activity to chat storage. |
| OpenAI Codex | The pinned [feature registry](https://github.com/openai/codex/blob/81b995a6c9a4c978f399775cfa5ce50702368749/codex-rs/features/src/lib.rs#L1188) marks its former GhostCommit feature removed. | No active backup lease protocol inferred. |
| Pi | The [Git checkpoint extension example](https://github.com/earendil-works/pi/blob/df1a6d8c83d5458003103b7a5dc6cb9b3d966fa2/packages/coding-agent/examples/extensions/git-checkpoint.ts#L10) is opt-in and distinct from default file tools. | Keep one workspace lease independent of any particular journal implementation. |
| Hermes Agent | [Checkpoint maintenance](https://github.com/NousResearch/hermes-agent/blob/5a070ced062fe66d15b566c0edb636e822d04134/tools/checkpoint_maintenance.py#L317-L343) is a workspace-wide retention reference; it does not verify Sancho's SDK lifecycle. | Keep retention rules unchanged and reuse Sancho's cooperative maintenance lock. |

## Verification

The combined PR run exposed a TUI test that counted event-loop iterations while waiting for asynchronous backup eligibility. The test now waits up to a fixed wall-clock deadline for the same queued input and checks that the next turn still runs. This changes the fixture, not the application deadline.

[Offline regression tests](../test/workspace-backup-cleanup.test.ts) use temporary roots and synthetic content, including a real separate Node host for the owner-exit case. They cover uncaptured non-Git projects, opt-in before queued admission, custom journals and subclasses, parallel owners, retryable failure, Stop during lease acquisition, cleanup while running/queued/backgrounded, a single disposal stop attempt, failed disposal and dead-owner cleanup. After the native and TypeScript build, 174 tests passed across seven related suites, including eight focused lease cases. A pre-build run failed existing cases that require the compiled file worker; those cases passed after the build. No real sessions, backup stores, provider requests or visible GUI were used. Physical crashes, external detached children and filesystem failures beyond the injected scenarios were not tested.
