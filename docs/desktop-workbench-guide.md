# Desktop workbench

## Sessions and layouts

Select **New session** and choose the current, a recent, or another project folder. Use tabs and split panes to keep sessions visible side by side. Closing a pane keeps its history and may leave a running turn active. Use **Stop** to request cancellation.

If the workbench view fails while the Runtime Host is still running, Sancho can reload the view once and reconnect to its sessions without resending your messages. Any short **Incomplete response** preview is temporary and is not part of the conversation. See [desktop recovery](desktop-recovery.md) for the limits and manual fallback.

| Action | Default shortcut |
| --- | --- |
| New tab or close view | Command-T or Command-W |
| Restore the last closed view | Command-Shift-T |
| Toggle the Context Tray | Command-Shift-K |
| Split left and right | Control-B, then `%` |
| Split above and below | Control-B, then `"` |
| Focus a neighboring pane | Control-B, then an arrow |
| Zoom or unzoom a pane | Control-B, then `z` |
| Open shortcut settings | Control-B, then Shift-C |

Release Control-B before pressing the next key. Shortcut settings and the built-in help show the active bindings.

## Context Tray and composer

Save selected text or an image from a reply, paste clipboard contents into the tray, or import an image from disk. Use **Insert into composer** or drag an item to the target session. Review the attachment before sending. The source link returns to the originating session when available.

Drag a tray card to Finder to export its original image or a UTF-8 text file. Copying an image to the system clipboard uses a PNG representation; the locally saved original is unchanged. Ordinary text copying keeps only the latest temporary in-memory copy buffer. Copy mode and an explicit buffer save keep durable local history; they do not send the text to a model.

Use `/compaction` in the composer to organize the current session history. A model request can be required. A provider switch preserves the local history and converts supported content for the next request.

## Approvals and models

The pane displays its provider, model, and reasoning effort beside Send. Changes apply to that session. Set defaults separately in **Model connections**.

Sancho shows a confirmation after a saved ChatGPT connection first signs in with plan usage enabled. With a connected ChatGPT plan selected for the session, **Manage usage** beside the composer opens ChatGPT usage settings.

The approval modes are Manual, Auto edit, Auto, and Allow all. Allow all skips repeated tool approvals and allows ordinary outbound destinations for the current session while that mode is active. Sandbox boundaries, explicit deny rules, workspace trust, TCP listening, real tool credentials, and teammate-session permissions still apply. Other modes restore network approval. Auto can use a separate model request to review command risk; network permission remains a separate decision. The CLI and desktop can switch mode during a turn.

See [local data and network activity](privacy.md) for how model requests, file backups, and the Context Tray handle data.

To recover selected files from a Workspace Backup, close the workspace and use [preview and restore in the standalone CLI](workspace-restore.md). This does not rewind the chat or reset Git.

## Extensions

Open **Extensions** in the toolbar. The **Skills** tab shows each skill's source and status. Select a skill to preview it, toggle availability, or insert `/skill <name>` into the composer. Review project entries before selecting **Trust workspace extensions**.

The **MCP** tab lets you add a server, test its connection, and enable or disable individual tools. **Refresh & Connect** attempts to connect to enabled, trusted servers. MCP calls follow the current tool permission policy. Workspace extension trust controls which project configurations can run or connect, while tool approval controls individual calls. A local stdio server runs outside the Shell sandbox. See [extension setup](sancho-installation.md#skills-and-mcp) and [privacy](privacy.md#extensions).
