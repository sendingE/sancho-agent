# Desktop and runtime architecture

The desktop app has three layers. The renderer displays the workbench and uses a limited IPC bridge. Electron Main manages windows and starts a Runtime Host over stdio. The Host owns the turn loop, provider calls, permission decisions, and session storage. The CLI shares those components directly.

```text
Renderer → Electron Main → Runtime Host → model connection
                                 ├─ session journal
                                 └─ tool policy
                                    ├─ file and Shell tools → macOS sandbox
                                    ├─ Skill reads → restricted local files
                                    └─ MCP calls → local process or remote endpoint
```

Electron Main calls the Sancho backend through the workbench backend interface. The interface carries requests and notifications between the shell and its backend. The Sancho backend still launches the bundled Host with the same arguments, shutdown behavior, and session data.

The Electron Main and Runtime Host exchange newline-delimited JSON-RPC. Requests carry IDs and streaming notifications update their session and pane. After a renderer reconnect, the current Host state is installed before newer updates are applied. Reconnecting a view is separate from restarting an exited Host or resuming a program.

Model conversations stay in a local history. Provider adapters convert the eligible history when building a request. The next provider can receive earlier user messages, attachments, and tool results.

Tool calls go through safety rules, the permission policy, and any required approval before execution. The supported macOS sandbox covers file and shell tools. Model calls and the display of remote reply images use different network paths, described in the [privacy guide](privacy.md).

The shared runtime resolves project extension trust before offering skills or MCP tools to the model. The skill registry can add a short list of active skills to model instructions and read specific skill files on demand. The MCP client connects to enabled, trusted servers to discover tools. Local stdio servers run as Host child processes with a filtered environment. Remote servers use the MCP HTTP client and a separate store for authentication tokens. Server trust and tool-call approval are separate decisions.

- [CLI entry point](../src/cli.ts)
- [Runtime Host](../src/runtime-host/host.ts)
- [Tool executor](../src/runtime/tool-executor.ts)
- [Skill registry](../src/skills/registry.ts)
- [MCP client manager](../src/mcp/client-manager.ts)
- [Desktop IPC allowlist](../src/desktop/main.ts)
