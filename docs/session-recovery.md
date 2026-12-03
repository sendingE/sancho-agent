# Session restart and tool outcomes

## What reopening does

Sancho uses the saved session journal to reconstruct conversation context. The
desktop transcript shows both older `user_message` events and current inbox
entries. The CLI uses the same journal to build the next provider request;
this change does not add transcript backscroll to the terminal. Opening an
existing journal does not call a model, repeat a tool, or
resume the interrupted process. It can preserve a recorded tool result and a
saved compaction summary independently of the status of a later tool.

If a run did not finish, Sancho closes the pending tool calls in its recovered
conversation with a description of the known outcome:

| Journal evidence for this tool call | Recovered outcome |
| --- | --- |
| A saved tool result | Preserve the actual result. |
| A settled audit event reporting success or a background launch, but no saved result | Preserve that reported fact; do not reconstruct the missing content or claim a process is still alive. |
| A settled event explicitly saying the action was not dispatched, or an intact planned-call suffix without a start | The tool did not run. |
| A dispatch/start marker with no result, an unverified journal source, or damage in the relevant suffix without a conclusive event | The outcome is unknown. Check actual state before retrying. |

For example, one parallel call can be waiting for approval while another was
already dispatched. Only the second has an uncertain effect after a crash.
The shared run phase cannot classify both calls. A function-call result added
by recovery contains a status explanation, not fabricated tool output. A
late audit explicitly attributed to an older run is ignored even if it shares
the current call ID.

```mermaid
flowchart TD
  A[Read journal once] --> B[Rebuild conversation and durable facts]
  B --> C{Tools pending after an interruption?}
  C -->|No| D[Open without running anything]
  C -->|Yes| E[Classify each pending call using its own evidence]
  E --> F[Persist one recovery event with explanations]
  F --> G[Pair the calls in context and show a warning when needed]
  G --> D
```

Malformed JSON lines are skipped and kept intact; a wholly unreadable journal
still fails to open. Missing records cannot be reconstructed. Unknown JSON
schema versions and records from another session remain errors. A custom
journal can optionally supply read provenance. Without it, a missing start
event alone is not treated as proof of a non-start.

## Research and tradeoffs

The comparison concerns local conversation recovery. External process adoption,
transport reconnect, branch/fork operations and automatic agent resumption are
separate behaviors. The following are the inspected paths, not an exhaustive
claim about each product or provider.

| Implementation | Evidence and scope |
| --- | --- |
| Claude Code | [Official checkpointing documentation](https://code.claude.com/docs/en/checkpointing) distinguishes conversation and file restoration. The public repository does not expose the CLI's journal crash classifier; no equivalence is assumed. |
| OpenAI Codex | [Rollout loader](https://github.com/openai/codex/blob/1843a4df93dfb8fc3a3a6380e886e89b46d52bac/codex-rs/rollout/src/recorder.rs#L1127) skips parse failures and counts them. This supports transferring gap evidence without publishing bad-line contents, but does not prove identical outcome classification. |
| Gemini CLI | [Chat recording service](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/services/chatRecordingService.ts#L725) loads saved conversation records and handles the legacy JSON-to-JSONL path. No OS process adoption follows from this read. |
| GitHub Copilot CLI | [Published changelog](https://github.com/github/copilot-cli/blob/9e146c6ea96281685b20fb0f6fc2996d3e854882/changelog.md) documents resumed CLI sessions, not the private runtime's treatment of missing tool-result events. |
| Kimi Code CLI | [Current SDK's local resume path](https://github.com/MoonshotAI/kimi-code/blob/7ed09816db7ae7c7887badbed9206d68592c1650/packages/node-sdk/src/sdk-rpc-client-v2.ts#L1847) folds saved wire data and trims replay by user turns. This is not guaranteed replay of side effects. |
| OpenCode | [Managed-server recovery](https://github.com/anomalyco/opencode/blob/c5341fe295ee34283e3a504db5f4e80dfccd0454/packages/core/src/session/execution/restart.ts#L58) uses durable claims, caps per-turn retries and explicitly identifies at-least-once effects. Sancho does not adopt automatic execution replay. |
| jcode | [Recovery tests](https://github.com/1jehuang/jcode/blob/2d4097806adc728420ef89c9079879a20e0e2ccf/crates/jcode-base/src/session/crash/batch_crash_tests.rs#L79) distinguish finding session metadata from authoritative load of damaged data. The exact per-tool classification is outside this comparison. |
| pi | [Session loading and projection](https://github.com/earendil-works/pi/blob/402b2134e4a664d684584d576773c2746154e163/packages/coding-agent/src/core/session-manager.ts#L579) rebuild model context and skip malformed lines. Sancho additionally uses the position of omissions for conservative per-call recovery. |
| Hermes Agent | [Gateway recovery note](https://github.com/NousResearch/hermes-agent/blob/1c995639c17da957365945abb9967d30c7cc0cca/gateway/run.py#L1029) is a gateway resume path, not an inference about arbitrary local programs. Sancho adds a notice without replaying the run. |

### Decisions and known limits

- Treat durable dispatch as evidence of a possible effect, not as proof that
  the effect occurred. A journal maintained by an untrusted writer is not
  an authoritative transaction log. Keep the existing tool, approval and
  sandbox rules.
- Keep automatic restart replay at **zero attempts**. In-flight provider
  retries during a live, user-started turn are a different mechanism. There is
  no generic idempotency or external state reconciliation for arbitrary tools.
- Do not adopt a surviving OS process after a Runtime restart. The current
  MXC 1.0.0 Seatbelt spawn path owns native process and stream handles; the
  public interface does not reattach to an already spawned Seatbelt process.
  Provisioned-container spawn APIs have different backends and start new
  processes. PID and recorded launch alone cannot authorize attaching or
  signalling. A recovery notice cannot prove a process has terminated.
- Keep optional idle summarization inactive. Reopening alone does not consume
  model quota. Existing user-requested and in-turn compaction remain unchanged.

## Verification

- Regression tests use temporary journals and scripted providers: old and
  current input, saved tool results and compaction summaries in desktop
  snapshots and actual CLI invocation requests, separate parallel outcomes,
  malformed lines before and after planning, a late audit from a prior run,
  and repeated reopen without re-execution. A synthetic launch record naming
  a currently live numeric PID does not become a registered process in a new
  Host. The test does not signal that PID or exercise a native adoption API.
- An independent source review identified the missing run attribution and
  the boundary between terminal model context and desktop notices. A
  focused rerun passed 98 tests across seven suites, including the existing
  installer, context compaction, provider continuity and backup maintenance
  cases that timed out or missed their event deadline during parallel runs.
- No real provider, physical desktop, erased whole-call reconstruction or
  reattachment of an OS handle was tested.
