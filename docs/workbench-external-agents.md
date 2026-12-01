# External agents in the desktop workbench

Open **New session** and choose **External agent…**. Select **Codex**, **Antigravity CLI**, or **Pi Agent**, then choose the workspace and confirm the executable. The workbench uses the agent you installed on this Mac. The agent runs its own model calls and tools. The workbench manages the desktop view, Context Tray, and a local message queue for each session.

## Install and sign in

| Agent | Terminal setup | Workbench connection |
| --- | --- | --- |
| Codex | Install Codex CLI and run `codex login`. Select your own ChatGPT account or set up a supported Codex credential. | `codex app-server --listen stdio://`. [Codex authentication](https://learn.chatgpt.com/docs/auth) · [App Server](https://learn.chatgpt.com/docs/app-server) |
| Antigravity CLI | Install `agy`, confirm `agy acp --help` is available, and sign in interactively with `agy`. | `agy acp`. [Antigravity ACP setup](https://antigravity.google/docs/ide/extensions/acp) |
| Pi Agent | Install Pi. Open `pi`, then use `/login` to configure the provider and credentials Pi should use. | `pi --mode rpc`. [Pi quickstart](https://docs.pi.dev/latest/quickstart) · [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) |

Use the provider and model configured in the chosen CLI. Account access, subscription quota, billing, and available models depend on that agent and its provider. The workbench uses the native credentials already available to the local executable. It passes a limited environment to the child, including paths to supported local profiles. A key exported only in a terminal may be unavailable to the app. Sign in persistently in the native CLI when possible.

If the command is missing in the app, locate it in your terminal with `command -v codex`, `command -v agy`, or `command -v pi`. Enter its absolute path in the new-session dialog. The workbench records that path for future reconnects. If you installed an npm-based CLI through a version manager, its launcher also needs a Node executable accessible to the GUI-launched process.

## Send, stop, and resume

- Text, supported images, and items attached from the Context Tray go to the chosen local agent when dispatched. A text clip goes in the prompt as a labeled reference. Images follow the workbench image preparation path and the agent's input support.
- The session sends one queued message at a time. During an active turn use **Queue** to send a separate turn afterward, or remove pending inputs before they start. When an agent supports steering, the normal send action can add input to the active turn. Native acceptance can mean the input was queued for delivery within that turn.
- **Stop** requests cancellation of the active turn. If starting the agent is still in progress, the workbench cancels that connection attempt. Pending messages stay queued and require an explicit resume. If the agent accepts the cancellation request but fails to finish the turn within 20 seconds, the workbench closes its connection and reports an unconfirmed outcome.
- When startup or prompt preflight fails before dispatch, the workbench puts the input back at the head of its queue. Resolve the reported problem, then resume the queue or remove the affected input. If the process disconnects after dispatch or gives an uncertain result, check the native conversation and workspace before sending that input again. The workbench keeps the attempted input visible and avoids automatic resubmission.
- Reopening a session shows the saved workbench transcript. The next send reconnects to the saved native session ID. A startup failure or an unavailable ID remains visible in that session. A new external session creates a separate conversation. After the app quits, reopening a session with queued inputs requires explicitly resuming the queue.

For example, send “Inspect the test failures” and queue “Summarize the findings.” If the agent finishes the first turn successfully, it receives the summary request next. If the process disappears after editing files, the first message remains in the transcript and the second stays queued. Inspect the native session and check the files before deciding whether to resume the summary request.

## Permissions, files, and local records

Codex and Antigravity CLI supply the approval requests and choices shown in the workbench. Pi runs its native tool configuration. The workbench dismisses Pi extension dialogs such as text input or confirmation. Use Pi's interface to respond to those dialogs. The execution policy and sandbox come from the agent you launched. The Sancho tool policy, credential vault, and tool-triggered backup controls apply to built-in sessions. The Antigravity ACP connection leaves filesystem access, the terminal, and MCP setup with the agent.

Use **Backups** for a manual snapshot of an external session's workspace. The workspace's backup mode and ignore rules still apply. For a non-Git folder, choose **On for all directories** to enable capture. Snapshot before starting an external run when you want a record of the starting files. Review captured files in the workspace backup history. The current app supports inspection of snapshots. External snapshots use the separate `workbench/backups/` directory under Sancho home and are outside native backup cleanup. Files may change during capture.

Workbench external-session records live under `workbench/sessions/` in your Sancho data directory (`~/.sancho` by default). They include the local transcript, executable path, workspace, queued inputs and supported attachments, and a mapping to the native session. Pending text is stored locally before dispatch so it can survive a restart. The file uses private local permissions. Review queued text and attachments before sending. The agent keeps its own conversation history and login. The transcript reflects events seen by the workbench and can differ from native history, especially after a disconnect or activity in another client. Use the native CLI for its full session history and agent-specific settings, Skills, MCP servers, and extensions.

| Agent | Session and turn behavior |
| --- | --- |
| Codex | Starts or resumes a native thread. Tracks the accepted turn ID for streaming, steering, interrupt, and final status. Forwards supported native command and file approval decisions. |
| Antigravity CLI | Uses the ACP capability handshake. Resumes the saved session when supported, with `session/load` as the history-replay fallback on compatible clients. The workbench already has its own transcript and skips that replay. Image input depends on the ACP handshake. |
| Pi Agent | Checks the returned native session ID after launch and resume. A Pi prompt acknowledgement covers admission. An accepted run settles after `agent_settled`, which follows native retry or continuation. A prompt handled entirely by an extension can finish without a model run. Pi can report an ID and path before writing native history. |

For a new Pi session, Workbench saves the native ID after preparing the input and before sending it. It releases this first binding if the turn stops before sending or Pi confirms that the prompt did not start. If an extension handles the prompt and the native history file is still absent, Workbench keeps the completed prompt in its transcript and continues using the live Pi process. On reopen, the next prompt starts a fresh native session and the handled prompt stays in local history. Existing bindings and IDs associated with native history or uncertain delivery are kept, including after recovery from an app exit.

## Design decisions

- Existing native sessions and the CLI keep their current data and runtime. External records have their own session IDs and bind to a single native conversation and executable. Moving a pane or reopening a layout keeps that identity. Session routing uses the saved record to preserve legacy native sessions with user-defined IDs.
- One backend interface serves the existing desktop. Session operations that require a native-only feature stay with that backend. External launch configuration uses a verified executable path and fixed arguments, with no shell and no implicit model or account fallback.
- Persist Workbench admission before sending. After a connection loss or an ambiguous acknowledgement, the input already attempted stays in history and later inputs stay paused. Explicit Stop pauses follow-ups, even if the active turn completes before the cancellation takes effect.
- If Codex does not acknowledge an instruction added to an active turn, Workbench records the uncertainty and pauses queued messages until you resume them. It does not interrupt the active turn or send the added instruction again. Replies and tool updates received during the save stay visible and are kept when the updated transcript is installed.
- The existing Context Tray remains the source of attached text and images. External approvals reflect choices from the target agent. Native authorization and rollback semantics remain owned by the runtime that performed the operation.
- Manual external snapshots have independent storage. Workbench has no reason to snapshot every external chat or apply a native before-tool guarantee to it.

## Runtime flow

```mermaid
flowchart TD
    A[Choose folder, agent, and optional executable] --> B[Save the workbench session]
    B --> C[Save an input in the session queue]
    C --> D{Queue running and no active turn?}
    D -->|No| E[Keep pending for removal or resume]
    D -->|Yes| F[Save the first input as active]
    F --> G[Connect or reopen the saved native session]
    G --> H[Prepare attachments and save any new Pi session ID]
    G -->|Startup or resume failed| I[Return the unsent input and pause]
    G -->|Stop before submission| M
    H -->|Preparation or save failed| I
    H -->|Stop before submission| M
    H --> P[Submit to the agent]
    P -->|Explicit preflight rejection| I
    P -->|Pi handled it and first native file is absent| Q[Keep completed local input and release the new native binding]
    Q --> L
    P --> J[Show live replies, tools, and requested approvals]
    J -->|Stop| K[Request native cancellation]
    J -->|Completed and queue unpaused| L[Save transcript and dispatch the next queued input]
    J -->|Added instruction unconfirmed| P[Keep the current turn; pause the queue]
    K -->|Cancellation confirmed| M[Save cancellation and pause any remaining queue]
    J -->|Failure or lost connection| N[Keep attempted input and record failure or uncertainty]
    K -->|Outcome not confirmed| N
    N --> O[Pause any remaining queue for review]
```

## Implementation and verification

The current desktop distribution starts the bundled Sancho Runtime Host for shared initialization, the Context Tray, and built-in sessions. External-agent turns go through the local queue and selected agent driver. Each driver handles its agent's protocol and lifetime. [Desktop entry](../src/desktop/main.ts) · [Router](../src/workbench/router.ts) · [External backend](../src/workbench/external-backend.ts) · [Session store](../src/workbench/external-store.ts) · [Codex](../src/workbench/drivers/codex.ts) · [Antigravity CLI](../src/workbench/drivers/agy.ts) · [Pi Agent](../src/workbench/drivers/pi.ts)

The driver, routing, backend, and attachment-retention suites passed 52 tests using simulated protocol responses or a fixture process. They cover session identity, streaming, cancellation, approvals, uncertain delivery, persisted queue recovery, and an explicit snapshot with temporary workspace files. The installed Codex App Server (0.172.0 and desktop-bundled 0.171.0 alpha), Antigravity CLI 1.5.20, and Pi 1.7.0 also completed a real protocol handshake with disposable profiles and networking blocked. The macOS workflow has a fixture-backed desktop scenario. Live accounts, billing and quotas, and native tool execution remain outside this evidence. [Codex tests](../test/workbench-codex.test.ts) · [Antigravity tests](../test/workbench-agy.test.ts) · [Pi tests](../test/workbench-pi.test.ts) · [Backend tests](../test/workbench-external-backend.test.ts)
