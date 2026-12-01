# Stop lifecycle

Sancho distinguishes stopping a turn, pausing queued inputs, and stopping a retained background program. An acknowledged request is not a guarantee that every process or external operation has ended.

```mermaid
flowchart TD
  A[Stop turn or pause queue] --> B{Target is still current?}
  B -- No --> C[Leave current work and its approvals alone]
  B -- Yes --> D[Invalidate old admission, pause queue, signal active work]
  D --> E[Retire pending approvals for the stopped work]
  E --> F{Driver and registered foreground cleanup observed?}
  F -- Yes --> G[Show local terminal result; keep queued work paused]
  F -- Failure or observation deadline --> H[Report failure or unconfirmed; do not restart or escalate]
  P[Stop a retained background program] --> Q[Snapshot only the requested registered handles]
  Q --> R[Close their process-owned network leases and request MXC termination]
  R --> S{Exit and cleanup confirmed?}
  S -- Yes --> T[Report stopped]
  S -- No --> U[Report partial failure; keep other work untouched]
```

## S02 — Superseded approvals and queued work

An input submitted before Stop can still be preparing attachments or a skill, or waiting for a serialized journal write. A per-session admission generation fences those old requests before they enter the input queue or start the next operation. Stop pauses the existing queue without deleting it. An explicit resume already in progress does not override a later Stop. The user can resume those inputs deliberately, or remove them before starting another prompt. A stop targeted at one run never retires a different run's approval. For example, a delayed Approve for a stopped write cannot start the sandboxed write, and a stale Stop for that write cannot dismiss the next run's question. In the TUI, a queue admission interrupted before it is written is rejected while the interactive prompt stays available.

The generation checks do not replace the existing abort signal checks after permission evaluation/before tool execution. An operation that has already been dispatched may have made changes; this is not rollback. The queue remains subject to its existing pause and approval rules.

## S03 — Scoped process termination

The owner executes `kill()` and observes `wait()` on the session's existing MXC handle. A process ID from another session is never acted on. Cancelling a turn keeps an explicitly retained program running; `/stop` only targets retained programs in this session. `/stop-process` and session disposal use the existing registered-handle stop path. Repeated requests for an in-progress stop share the same handle operation, and a failure on one handle does not suppress the attempt on another. No PID scans, unmanaged process kills, new signal escalation, watchdog, or host restart were added. The macOS fixture checks an ordinary descendant of a synthetic background command; this does not establish that detached or remote work can be stopped.

## S04 — Stop receipts and cancellation audit

The Runtime Host acknowledges the requested stop separately from the later outcome. The turn receipt reports local settlement, failure, or an unconfirmed result after five seconds. Unconfirmed registered foreground handles are named by their Sancho process IDs where available; a settled turn alone is insufficient when one of those handles has not confirmed completion. The UI does not use the diagnostic receipt to alter the state of a newer turn. An explicit `/stop` also reports the number of confirmed retained exits and names any failed or still unconfirmed registered handles within five seconds. The bound is for reporting. A late outcome still follows normal turn or process cleanup; Sancho does not detach the handle or send a second signal simply because the receipt is unconfirmed. `/stop-process`, policy revocation, and disposal keep their existing wait semantics. No blanket claim is made about remote cancellation, arbitrary descendants, or undoing tools that already ran.

The existing cancellation journal records the request and then the actual local outcome, not a success generated at the observation deadline. On reopen, a request without a terminal record is treated as unconfirmed. This work adds no raw tool output, credentials, or cancellation reason to the journal or model context.

## S05 — Temporary grants follow their owner

A normal foreground turn abort still closes its signal-scoped egress and credential resources. The existing authenticated credential path does not allow retained background commands. An explicitly retained command keeps only its own egress lease, under the existing network policy, after the initiating turn ends. Stopping that program closes the lease before needing a positive MXC exit acknowledgement; failed termination or output cleanup must not skip the close. Session disposal/Host shutdown begins revocation without waiting for unrelated running code to return, and still waits for normal cleanup. A stopped program alone does not revoke the user's lasting Session approval or affect another session's lease. Explicit permission revocation keeps its existing scope. Revocation cannot recall credentials previously disclosed to an external program.

## Source comparison and decisions

| Reference | Verified boundary | Implication for Sancho |
|---|---|---|
| [Claude Code release notes](https://github.com/anthropics/claude-code/blob/8dc5794cacc417dfb6d92fca65c503872275f3ee/CHANGELOG.md#L262) | The public release notes distinguish cancelling an approval from submitting its input in the VS Code surface. These notes do not prove CLI process teardown, ordering, or defaults. | Keep approval handling part of the targeted stop; no claim of matching the proprietary runtime. |
| [Codex interrupt](https://github.com/openai/codex/blob/1843a4df93dfb8fc3a3a6380e886e89b46d52bac/codex-rs/app-server/src/request_processors/turn_processor.rs#L1590), [turn cleanup](https://github.com/openai/codex/blob/1843a4df93dfb8fc3a3a6380e886e89b46d52bac/codex-rs/core/src/tasks/mod.rs#L680), [registration cleanup](https://github.com/openai/codex/blob/1843a4df93dfb8fc3a3a6380e886e89b46d52bac/codex-rs/core/src/tools/network_approval.rs#L86) | Validates the targeted turn and ties its normal response to a terminal event; its untargeted startup path acknowledges submission. Signals abort before clearing approvals. A network registration releases its own state. | Adopt target validation and owner-scoped cleanup, retain a separate immediate acknowledgement and delayed receipt. Unlike Codex's internal pending-work handling, Sancho deliberately leaves its queue paused. |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/cli/src/ui/hooks/useGeminiStream.ts#L888) | The CLI first aborts the request, then cancels pending tool calls, and synthesizes cancellation results to preserve tool-call pairing. | Adopt signal-first ordering; retain Sancho's existing journal and recovery semantics rather than treating a synthetic result as process proof. |
| [GitHub Copilot CLI release notes](https://github.com/github/copilot-cli/blob/9e146c6ea96281685b20fb0f6fc2996d3e854882/CHANGELOG.md#L300) | Public notes confirm startup Ctrl+C and interruption of a running turn in the described Vim key path, not the inner lifecycle or child-process handling. | No implementation copied or inferred. |
| [Kimi Code CLI tool executor](https://github.com/MoonshotAI/kimi-code/blob/7ed09816db7ae7c7887badbed9206d68592c1650/packages/core/src/tool/tool-executor.ts#L713) | On this executor path, a per-tool stop transitions state, aborts the signal, logs the request and handles callback errors. This does not prove its CLI-wide exit semantics. | Keep request and actual cleanup as separate observations. |
| [OpenCode coordinator](https://github.com/anomalyco/opencode/blob/c5341fe295ee34283e3a504db5f4e80dfccd0454/packages/core/src/session/run-coordinator.ts#L146), [execution service](https://github.com/anomalyco/opencode/blob/c5341fe295ee34283e3a504db5f4e80dfccd0454/packages/core/src/session/execution.ts#L177) | Claims old wakes, acknowledges the interrupt before cleanup, and distinguishes new admissions during cleanup. Its resume path may wake steering or control work but keeps next-turn entries parked in the shown branch. | Adopt fencing and separate acknowledgement/settlement; do not automatically wake old inputs on stop. |
| [jcode](https://github.com/1jehuang/jcode/blob/2d4097806adc728420ef89c9079879a20e0e2ccf/crates/jcode-app-core/src/server/client_lifecycle.rs#L864) | Dispatches cancellation independently of a possibly blocked outbound acknowledgement. A queued acknowledgement is not evidence of exit. | Keep the Runtime stop from depending on a renderer's ability to display the receipt. |
| [Pi](https://github.com/earendil-works/pi/blob/402b2134e4a664d684584d576773c2746154e163/packages/coding-agent/src/core/agent-session.ts#L2635) | AgentSession aborts the current run and relevant auxiliary activity and waits for idle. This is local agent settlement. | Same cooperative boundary; Sancho adds a reporting-only timeout. |
| [Hermes CLI](https://github.com/NousResearch/hermes-agent/blob/1c995639c17da957365945abb9967d30c7cc0cca/hermes_cli/cli_commands_session_tools.py#L124) | Its interactive `/stop` can interrupt the turn and dispatch background cleanup separately; cleanup can outlive the command handler. | Retain the narrower Sancho `/stop` scope, with a separate current-turn stop. |
| [Claude Agent SDK Python client](https://github.com/anthropics/claude-agent-sdk-python/blob/6c1b03f920981a5e93efae884a31fadbfabb9418/src/claude_agent_sdk/_internal/query.py#L847), [TypeScript release notes](https://github.com/anthropics/claude-agent-sdk-typescript/blob/e774912de028d8510dd353577571cc957efa028b/CHANGELOG.md#L673) | Python submits a runtime control request. The inspected TypeScript distribution (`@anthropic-ai/claude-agent-sdk` 0.3.322, `sdk.mjs` interrupt control path) delegates execution too, and release notes describe version/config-dependent retention and optional queued cancellation. The native worker's internal process guarantees are not established by this interface. | Explicit runtime and application scopes, no implicit cancellation of every background task. |
| [OpenClaw managed job egress](https://github.com/openclaw/openclaw/blob/55dd8b43b9be7595fed7af90b0d0b04928d0fed3/src/secrets/job-egress.ts#L53), [proxy worker](https://github.com/openclaw/openclaw/blob/55dd8b43b9be7595fed7af90b0d0b04928d0fed3/src/secrets/egress-proxy/proxy-worker.ts#L131) | Registers a scoped grant with abort/finally cleanup; the revoke path fences usage before waiting for its worker. | Close only the selected routes immediately, keeping process wait as a separate step. |

The comparison covers the documented entry point, normal execution, acknowledgement/failure, and scope counterexamples. A capability in one client or optional branch is not attributed to every surface. No third-party implementation code was copied.

## Verification and remaining boundaries

- The focused offline gate passed 105 tests across Runtime Host, TUI, desktop command dispatch, cancellation audit, and sandbox lifecycle. Cases include late approval, unrelated stop requests, input preparation interrupted before admission, a queue resume racing with a newer stop, eventual turn and retained process settlement after a reporting timeout, partial stop failures, and revocation before process exit. They preserve previously tested separation of background work from the current turn.
- Native macOS MXC fixtures cover normal background descendants and isolated network lease closure. Application tests use synthetic sessions/commands, with no live model, credential account, remote program, or installed desktop app. The production renderer builds; its new notice was not manually exercised in Electron.
- An independent review and rerun found the interrupted TUI queue admission could close the entire chat. The corrected branch passed all 105 focused tests in that rerun and five selected native MXC tests. A broader local run hit deadline failures while multiple native/test jobs were running; it was not an all-green final run. The affected Host checks and the development-native suite passed when run separately. The staged source audit reported no findings.
- A locally uncooperative operation, detached descendant, or remote tool can remain unconfirmed. There is no automatic replay, file rollback, or stop escalation. The new UI notice does not turn a reporting timeout into an execution timeout.
