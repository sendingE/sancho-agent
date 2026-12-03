# Verify the default journal isolation boundary

The trusted runtime writes the session journal. A workspace-write MXC process
can write a normal project file, but cannot read or mutate the journal under
the separate Sancho data root, remove it, or rename its parent session
directory. Following an ordinary symbolic link from the workspace does not
give that process permission to write to the journal. This change adds a
regression test; it does not change permission policy.

```mermaid
flowchart TD
  A[Runtime appends the session journal in the data root] --> B[Launch a workspace-write tool using MXC]
  B --> C{Requested filesystem path}
  C -- Normal workspace path --> D[Workspace write allowed]
  C -- Data root or its alias --> E[Seatbelt refuses access]
  E --> F[Trusted runtime can still append and read the journal]
```

The CLI uses the same application data root for journal storage and the
default executor. The desktop Host passes its data root to its tools.
[`MxcExecutor`](../src/sandbox/mxc-executor.ts) separates the workspace and
data roots and [the Seatbelt policy](../src/sandbox/seatbelt-profile.ts)
denies protected paths. [`FileEventJournal`](../src/runtime/event-journal.ts)
is the runtime-side writer. Owner-only file permissions by themselves do
not separate two processes running under the same account.

## Comparison and verification

- [Claude Code's sandbox documentation](https://code.claude.com/docs/en/sandboxing)
  describes enabling filesystem isolation for the Bash tool. It does not
  establish an all-tools, tamper-proof journal guarantee.
- [Codex Seatbelt source](https://github.com/openai/codex/blob/1843a4df93dfb8fc3a3a6380e886e89b46d52bac/codex-rs/sandboxing/src/seatbelt.rs#L805)
  checks writable roots and protected subpaths. The guarantee depends on
  the active profile and effective paths, not on JSONL append mode.
- [Pi's local Bash operation](https://github.com/earendil-works/pi/blob/402b2134e4a664d684584d576773c2746154e163/packages/coding-agent/src/core/tools/bash.ts#L130)
  spawns a shell. Additional isolation depends on its execution environment;
  the default local spawn alone is not an OS journal boundary.
- [Hermes's local executor](https://github.com/NousResearch/hermes-agent/blob/1c995639c17da957365945abb9967d30c7cc0cca/tools/environments/local.py#L1302)
  starts a local subprocess. A container or remote backend has a separate
  filesystem boundary; the journal database format alone is not protection.

The native fixture uses a disposable workspace, a synthetic journal and
the actual macOS policy. It checks a successful write in the workspace and
a later successful trusted append, not just failed shell exit statuses. No
real session or account was used. The targeted macOS test passed; independent
source review confirmed the default CLI/desktop data-root wiring and scope.
This covers the normal CLI/TUI and desktop
data-root arrangement. Nonstandard embedder paths, pre-existing filesystem
objects created by unrelated host programs, unrestricted host code and
administrators are outside this claim. This is neither a signed audit log
nor a guarantee that records cannot be changed by a trusted host process.
