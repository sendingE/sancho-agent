# Desktop workbench recovery

The workbench can reload a failed view while the original Runtime Host is still running. A failed response can also appear as a short, temporary preview while Sancho is retrying that turn. Neither change starts a new turn, submits a draft or replays pending approvals.

## A07-P01: reload the view, keep the running work

For example, if the renderer exits mid-response and the Runtime Host survives, Electron Main can load the workbench page again. Each pane reattaches through the existing `session/open` snapshot and bounded synchronization logic; it does not use `turn/start`. Session state, pending approvals and task ownership remain in the Host. A reload still depends on both the page and session attachment succeeding.

```mermaid
flowchart TD
  A[Workbench renderer exits] --> B{Current window still crashed?}
  B -- No or clean exit --> C[Leave it alone]
  B -- Yes --> D{Same Runtime Host alive?}
  D -- No --> E[Explain restart; do not restart work]
  D -- Yes --> F{Recoverable exit and automatic reload unused?}
  F -- Yes --> G[Load the workbench once]
  F -- No --> H[Offer a manual view reload]
  G -- Page failed or crashed again --> H
  G -- Page loaded --> I[Attach each session and apply fresh state]
  H -- User opts in and same Host still alive --> I
```

The budget is one automatic reload per native workbench window, with at most one manual reload for each fallback prompt. The action is guarded by the original child-process identity and the live window. A clean exit, closing window, app shutdown or an already recovered language switch does not reload. Renderer launch and integrity failures do not retry automatically. The Context Tray and app relaunch are outside this feature. No automatic restart is offered for an exited Host; the existing session-attachment retry behavior remains separate.

## A07-P02: show a failed response during its retry

For example, a model streams `I found the cause…` but then its connection fails. The current turn retries independently of the UI. On the same live Host, a reattached pane can show that text as **Incomplete response · Temporary preview**, separate from the new live response. It never enters conversation context, journal, or the final answer. A successfully finished response still follows the normal transcript path.

```mermaid
flowchart LR
  A[Failed response attempt] --> B{Any partial text?}
  B -- No --> C[Keep last available preview for this active turn]
  B -- Yes --> D[Redact and bound in Host memory]
  D --> E[Live notification or current session snapshot]
  E --> F[Plain-text temporary preview]
  C --> G[End or replace turn]
  F --> G
  G --> H[Clear the preview]
```

The cache holds one non-empty preview per active turn, at most 8 KiB of UTF-8 text per preview and 32 sessions per Host, evicting the oldest entry under pressure. This includes the most recent non-empty failed attempt, not the full stream history. The desktop also clears the display on disconnect, session switch and journal failure. Sancho uses the existing known-pattern redactor and omits a preview whose capture ends inside a recognized sensitive value; this does not detect arbitrary secrets. The preview is a separate plain-text UI element and is never automatically exported. Reconnecting to a new Host or reopening completed, failed or aborted turns cannot restore it. Persistent failed drafts, durable reconnect cursors and replay of work are out of scope.

## Reference implementations

| Project | Evidence and boundary | Sancho decision |
| --- | --- | --- |
| Claude Code | The [public repository](https://github.com/anthropics/claude-code/tree/8dc5794cacc417dfb6d92fca65c503872275f3ee) does not establish its desktop renderer lifecycle or failed-preview retention. | No desktop behavior inferred. |
| OpenAI Codex | [App Server contract](https://github.com/openai/codex/blob/1843a4df93dfb8fc3a3a6380e886e89b46d52bac/codex-rs/app-server/README.md#L17) describes pending approvals on client reconnection. It does not establish the desktop crash handler. | Reattach to the existing session; keep the Host authoritative. |
| Gemini CLI | [Session management](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/docs/cli/session-management.md#L32) describes persisted CLI session resume. It does not establish a live desktop recovery policy. | Keep view recovery separate from restart and persisted history. |
| GitHub Copilot CLI | The [public repository](https://github.com/github/copilot-cli/tree/9e146c6ea96281685b20fb0f6fc2996d3e854882) exposes distribution and documentation, not verified desktop lifecycle or preview implementation. | No desktop behavior inferred. |
| Kimi Code | [Desktop release notes](https://github.com/MoonshotAI/kimi-code/blob/7ed09816db7ae7c7887badbed9206d68592c1650/release-notes/1.3.0/changelog.en.md#L26) mention renderer-crash fixes; [separate release notes](https://github.com/MoonshotAI/kimi-code/blob/7ed09816db7ae7c7887badbed9206d68592c1650/docs/en/release-notes/changelog.md#L720) describe retention on user interruption, a different case from a failed model attempt. Neither establishes identical retention or reload rules. | Keep failed text local to the active display; do not add it to model input. |
| OpenCode | [An Electron plugin integration fixture](https://github.com/anomalyco/opencode/blob/c5341fe295ee34283e3a504db5f4e80dfccd0454/packages/gui-plugins/src/browser/electron-webauthn.fixture.ts#L190) loads its own view after a crash. It does not establish the main product's behavior. | No main-product behavior inferred. |
| jcode | [Multi-client reload tests](https://github.com/1jehuang/jcode/blob/2d4097806adc728420ef89c9079879a20e0e2ccf/tests/e2e/reload_multiclient.rs#L146) exercise session reattachment around a daemon takeover, a different failure boundary. | Do not reload or replace the Host for a view failure. |
| Pi / P2 | [The macOS web view delegate](https://github.com/earendil-works/pi/blob/402b2134e4a664d684584d576773c2746154e163/apps/p2-mac/Sources/P2Mac/BrainPage.swift#L302) reloads after WebKit content-process termination; no cap appears in that handler. | Reload only the view, with a single automatic attempt. |
| Hermes Agent | [Desktop lifecycle policy](https://github.com/NousResearch/hermes-agent/blob/1c995639c17da957365945abb9967d30c7cc0cca/apps/desktop/electron/window-renderer-lifecycle.ts#L13) limits crash reloads and shares a rolling budget across its windows. | Use a simpler per-window lifetime budget and manual fallback. |

## Verification

- The TypeScript/native build and 83 targeted offline tests passed. A test run before the MXC helper was built failed five existing sandbox-dependent Host cases; building the helper and rerunning resolved those failures.
- [Renderer recovery policy tests](../test/desktop-renderer-recovery.test.ts) cover one automatic attempt, a repeat or reentrant crash, missing or replaced Host, clean exit, closed window, launch/integrity failures and the guarded manual path.
- [Preview unit tests](../test/failed-attempt-preview.test.ts) cover turn identity, empty attempts, eviction, UTF-8 truncation and recognized credentials. [Host integration tests](../test/runtime-host.test.ts) use a scripted provider: the first attempt streams a synthetic marker and fails, the retry streams different text, and reattachment displays only the sanitized preview. The test inspects final transcript, the journal and retry input. No real model is called.
- Existing [session synchronization tests](../test/desktop-session-sync.test.ts) exercise session identity, snapshot ordering, bounded buffering, gaps and resynchronization without a GUI. The [macOS CI desktop test](../scripts/session-sync-ui-test.mjs) also terminates a real Electron renderer during an offline pending approval and checks that Main reloads the same window with the existing Host, split view, drafts and approval. It asserts that recovery neither calls the model again nor submits the approval. Native fallback dialogs and visual layout are not interactively verified by this test.
- The complete offline suite passed (1,220 tests passed, 10 skipped). Independent source review checked renderer identity before/after reload, the bounded fallback, transcript/preview separation and terminal clearing. No new automatic work path was found. This review was not a separate live GUI test.
