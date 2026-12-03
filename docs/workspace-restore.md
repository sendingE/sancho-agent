# Restore selected files from a workspace backup

Sancho can bring back a file stored in one of its existing workspace backups. It leaves unnamed files, chat history, your Git index and your branch alone. Close the workspace in Sancho (including terminals using its TUI) and pause editors, watchers or other processes that may write the selected files before applying a restore.

```sh
sancho backup list
sancho backup restore-preview "$SNAPSHOT_ID" -- src/main.ts "notes/design notes.md"
sancho backup restore-inspect "$PREVIEW_TOKEN" -- src/main.ts
sancho backup restore-apply "$PREVIEW_TOKEN" -- src/main.ts "notes/design notes.md"
```

Copy the backup ID from the list and token from the preview output. Any differing existing file is marked `possible_manual_edit`: Sancho knows it differs from the backup but has no evidence of who wrote it. Inspect before confirming. Inspection shows before and target text for one selected UTF-8 file up to 64 KiB, including private text if present. Larger files and binary files show byte count and mode. Preview and recovery status do not print file bodies.

Apply requires the same file set and a token valid for ten minutes. Preflight checks the entire plan and stops without writing if it detects a change to the selected paths or their backup. Sancho checks each destination again immediately before writing it. A missing selected file can be recreated if its parent exists. An unrecorded file is never treated as a deletion instruction: it may have been ignored or simply not present when the backup was taken.

If restore fails or is interrupted, inspect local receipts. The receipt ID printed by `restore-apply` also appears in `restore-list`, including when the process exited without printing it.

```sh
sancho backup restore-list
sancho backup restore-status "$RECEIPT_ID"
sancho backup restore-undo-preview "$RECEIPT_ID" -- src/main.ts
sancho backup restore-inspect "$NEW_PREVIEW_TOKEN" -- src/main.ts
sancho backup restore-apply "$NEW_PREVIEW_TOKEN" -- src/main.ts
```

Automatic rollback touches only a file Sancho verified it wrote, and only while its identity and bytes still match. `rollback_incomplete` means at least one result could not safely be confirmed or reversed. `in_progress` may indicate an interrupted process and does not prove there is a live writer. A fresh explicit undo uses the same conflict checks. It can remove a file only if the original path was absent, the receipt verified creation, and the current file still matches that recorded creation. An unverified, replaced or subsequently edited file is left alone for manual review.

## Implementation report

| Scope | Decision and implementation |
| --- | --- |
| R04 · eligibility and inspection | [`WorkspaceRestore.preview` / `inspect`](../src/backup/restore.ts) accepts one to 32 literal workspace-relative paths and a retained backup for that exact workspace. It verifies the private Git tree, reads only selected regular blob contents, and never checks out that tree. [File guards](../src/backup/restore-files.ts) refuse path traversal, Git metadata, symlinked parents or leaves, hard links and non-regular files. Parent directories must already exist on the workspace volume. |
| R05 · conflict review and application | [`WorkspaceRestore.apply`](../src/backup/restore.ts) revalidates the whole selection and the workspace and file identities; hash, mode, inode, modification time and change time participate. Only the standalone CLI exposes writes, with both the token and exact path list. Existing persisted session leases block restore in the same workspace or an overlapping directory. New files are published with no-clobber creation. |
| R06 · recovery and honest outcomes | Before mutating the workspace the CLI synchronizes a receipt containing the exact prior bytes, the prior absence of a newly created file, and per-file status. It records progress before and after each write. A later failure attempts compensation in reverse order; a changed or unverified destination is left alone and reported as unconfirmed. A fresh, explicit undo uses before-images only if they match the saved state; corrupt records are refused. No automatic recovery runs after a process crash. |

```mermaid
flowchart TD
    A[Select backup and file paths] --> B{Supported paths and retained backup?}
    B -- No --> X[Reject without changing workspace]
    B -- Yes --> C[Report differences; optionally inspect each selected file]
    C --> D{Exact confirmation, idle workspace, unchanged selection?}
    D -- No --> X
    D -- Yes --> E[Durably save before-images and receipt]
    E --> F[Recheck each path and apply]
    F --> G{All writes verified?}
    G -- Yes --> H[Return applied receipt]
    G -- No --> I[Reverse only verified, still-unchanged writes]
    I --> J[Report rolled back or rollback incomplete]
    E -. Process interrupted .-> K[Inspect durable receipt before further edits]
    J --> K
    K --> C
```

### Framework evidence and choices

| Framework or path | Verified behavior; consequence for Sancho |
| --- | --- |
| Claude Code | The [official checkpointing guide](https://code.claude.com/docs/en/checkpointing#limitations) documents code/conversation rewind and warns it can discard external edits to files already tracked by Claude. Shell-only files are out of scope unless already tracked. It documents skipping linked paths. Sancho also rejects linked paths, and requires exact conflict confirmation because it uses a pre-tool tree with no per-path edit history. These are product claims, not a public CLI core audit. |
| OpenAI Codex | [`thread/revert`](https://learn.chatgpt.com/docs/app-server#revert-thread-history) reverts paginated conversation history without changing local files. The pinned [App Server source documentation](https://github.com/openai/codex/blob/1843a4df93dfb8fc3a3a6380e886e89b46d52bac/codex-rs/app-server/README.md#L685-L692) distinguishes this from replay of historical rollback markers. That is not a reference for file writes. |
| Gemini CLI | The [shadow Git service](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/services/gitService.ts#L415-L419) restores from a selected checkpoint and then removes untracked files. Sancho reuses its own independent Git object store but does not bring this whole-workspace behavior into selected-file restore. |
| GitHub Copilot CLI | The [public release notes](https://github.com/github/copilot-cli/blob/9e146c6ea96281685b20fb0f6fc2996d3e854882/changelog.md#L4757-L4764) describe undo of a turn and its file changes; [another entry](https://github.com/github/copilot-cli/blob/9e146c6ea96281685b20fb0f6fc2996d3e854882/changelog.md#L4451-L4454) notes unavailable cases. The public distribution repository does not establish conflict handling or rollback internals. |
| Kimi Code CLI | The [VS Code handler](https://github.com/MoonshotAI/kimi-code/blob/7ed09816db7ae7c7887badbed9206d68592c1650/apps/vscode/src/handlers/file.handler.ts#L130-L141) offers a baseline undo for a file or tracked changes. That is evidence for the editor extension, not a confirmed equivalent in the standalone CLI. |
| OpenCode | The [session revert path](https://github.com/anomalyco/opencode/blob/c5341fe295ee34283e3a504db5f4e80dfccd0454/packages/core/src/session/revert.ts#L24-L73) captures the original snapshot and restores selected changed files from another tree. The [snapshot service](https://github.com/anomalyco/opencode/blob/c5341fe295ee34283e3a504db5f4e80dfccd0454/packages/core/src/snapshot.ts#L212-L234) scopes the restore to explicit worktree-relative paths. This is a useful comparison for selected files plus a way back, without assuming equivalent conflict checks. |
| jcode | The [restart command](https://github.com/1jehuang/jcode/blob/2d4097806adc728420ef89c9079879a20e0e2ccf/src/cli/commands/restart.rs#L86-L126) restores saved sessions and windows. No equivalent selected-file operation was established by the examined paths. |
| pi | The [optional example extension](https://github.com/earendil-works/pi/blob/402b2134e4a664d684584d576773c2746154e163/packages/coding-agent/examples/extensions/git-checkpoint.ts#L20-L48) uses Git stash entries and prompts when forking; that is not pi's default lifecycle or an independent file-restore store. |
| Hermes Agent | The [restore manager](https://github.com/NousResearch/hermes-agent/blob/1c995639c17da957365945abb9967d30c7cc0cca/agent/checkpoints/manager.py#L1379-L1406) can use a last-write ledger and takes a pre-rollback snapshot. A safe selection without a ledger can fall back to full restore; an explicit selected list has different behavior. Sancho cannot classify Agent-written paths from pre-tool backups alone, so it never takes the full-restore fallback. |
| Claude Agent SDK | The pinned [Python client](https://github.com/anthropics/claude-agent-sdk-python/blob/6c1b03f920981a5e93efae884a31fadbfabb9418/src/claude_agent_sdk/_internal/query.py#L869-L882) sends `rewind_files` to the paired runtime with opt-in checkpointing. The published TS SDK 0.3.322 sends `rewind_files` with an optional `dry_run`; its [public changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/e774912de028d8510dd353577571cc957efa028b/CHANGELOG.md#L597-L599) describes a missing-backup false-success fix. These client artifacts do not establish the engine's implementation. |
| Cline | The [session versioning service](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/core/src/session/session-versioning-service.ts#L347-L373) attempts transaction rollback, then surfaces recovery failures separately. Sancho similarly distinguishes a reversible failure from a failure that needs manual recovery. |

Comparisons were checked in four passes: entry and enablement, normal write path, failure/recovery path, then counterexamples and Sancho's actual CLI wiring. Historical regressions checked: backup existence does not imply restore; missing in a backup does not establish prior absence; a chat rewind is not a file rewind; a conditional safe mode is not a universal conflict guarantee; workspace writes must not alter the user's Git metadata.

### Verification and remaining boundaries

The [offline suite](../test/workspace-restore.test.ts) passed all 13 restore cases on macOS. It covers exact selection, expiry, read-only conflicting preview and inspection, Git and non-Git restore, preservation of unselected files and Git state, active sessions, metadata and link refusal, replacements with the same bytes but a different identity, receipt integrity, the reserved recovery slot, and both successful and blocked compensation. Independent source review caught an unclear undo-deletion boundary, missing receipt integrity checks and the limit on repeated recovery; these details now have targeted tests or explicit guidance. The four restore, backup, ignore and cleanup suites passed all 83 tests after building the native MXC profile and compiling TypeScript. The tests use disposable workspaces, a local Git binary and no model. An initial run without compiled components failed the native shell/file-worker integration fixture; the built run passed it. An externally killed process between filesystem operations was not tested; the ordered persistence and `in_progress` handling are source-verified. Linux and network-mounted filesystems were not run in the macOS verification.

- The CLI handles files up to 4 MiB, with a 16 MiB aggregate limit on current bytes and a separate 16 MiB aggregate limit on target bytes. It retains at most 32 pending previews and 32 recovery receipts per workspace; regular restores reserve the final slot for one recovery operation. If that recovery also fails, no further CLI apply can start while all slots are occupied. Read-only status, inspection and before-images remain available. The private JSON receipts in `workspace-restore/<workspace-hash>/receipts` under Sancho home store the previous file bytes as Base64 in `files[].before.data`, paired with `path` and permission `mode`. Keep the receipt you need and recover bytes to a separate location for manual review, or securely archive obsolete receipts outside the active directory while no restore is running. There is no automatic deletion, receipt-cleanup command, or encryption. The normal 15-day/500 MiB backup cleanup does not touch these files.
- Individual replacement is atomic for readers, but filesystem preflight and publication are not a kernel compare-and-swap against unrelated local writers. Simultaneous editors, background services outside persistent Sancho leases, and deliberate same-user filesystem races are not covered by the checks. Pause them before applying; the receipt does not make the whole multi-file transaction atomic. Arbitrary process death may leave an in-progress receipt and a staged file.
- Git stores content and executability, not complete file metadata. Restore keeps current read/write permissions where possible and applies the backed-up executable bit; new files start private. Atomic replacement creates a new inode and can drop existing ACLs, ownership and extended attributes. Directory recreation, symlink restoration, whole-tree reset, automatic deletion of paths absent from a backup, and desktop/TUI restore were not added. They would require a broader safety and interface contract.
