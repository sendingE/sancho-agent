# Installation and development

Desktop and sandboxed tools are supported on Apple Silicon with **macOS 15 or newer**. The Linux source job covers the build and portable tests. It does not provide a Linux desktop installer or a Linux sandbox backend. Intel and older macOS versions are outside the first release's support scope.

Use Node.js 24 or newer and the pnpm version specified in `package.json`. macOS source builds also require a Rust toolchain with Cargo for the sandbox profile helper. The pinned Electron runtime is 45.5.0 with bundled Node.js 24.22.3.

```sh
pnpm install --frozen-lockfile
pnpm desktop
```

Set up a connection from **Model connections**. A terminal session uses the current directory as its workspace:

```sh
pnpm sancho providers list
pnpm sancho login
pnpm sancho chat
```

Use `pnpm sancho --help` for commands. Model API keys can be piped from a password manager to `pnpm sancho providers save <id>`.

Run `pnpm test` for source tests; it opens no Electron test windows. `pnpm desktop:pack` builds a local app directory for inspection. The command downloads pinned Electron, ripgrep and Python distributions, installs the hash-locked proxy build/runtime dependencies and bundles its independent credential runtime. It needs network access during packaging; users of an installer need no separate Python or proxy installation. This local build has no Sancho Developer ID signing or notarization. Visible UI tests require an explicitly scheduled session through the test launcher; native clipboard acceptance runs only on a dedicated macOS 15 CI desktop.

## Skills and MCP

Put a skill in a directory containing `SKILL.md`, such as `~/.sancho/skills/release-review/SKILL.md` for global use or `.sancho/skills/release-review/SKILL.md` in a project. Sancho also discovers skills under `.agents/skills` and `.claude/skills` in your home directory and workspace. Open **Extensions → Skills** to inspect the source, enable a skill, or insert `/skill <name>` into the composer.

Open **Extensions → MCP → Add Server** to configure a local stdio executable or a remote HTTP endpoint. Global entries live in `mcp.json` under the Sancho home. Project entries come from `.sancho/mcp.json` or the read-only compatibility file `.mcp.json`. Choose **Trust workspace extensions** before using project entries. If a project's MCP configuration changes outside Sancho, review it and trust it again.

Use HTTPS with authenticated remote servers. For remote authentication, use the MCP token field or supply the token through standard input to `pnpm sancho mcp add <server-id> --url <https-url> --token-stdin`. Keep authentication values out of URLs and ordinary headers. **Test Connection** can start a local MCP process or contact a remote server, so use it with a server you intend to run or contact. See the [privacy guide](privacy.md#extensions) for what leaves the device.

```sh
pnpm sancho skills list
pnpm sancho mcp list
pnpm sancho mcp test <server-id>
```

## Optional CLI installation

Run `./install.sh` from the source tree. The installer checks prerequisites, builds the checkout and may set up the command's PATH for your shell. `SANCHO_INSTALL_DIR` sets the command directory. `SANCHO_HOME` sets the application data and standalone package directory.

`./uninstall.sh` removes the installed command and package while preserving user data. `./uninstall.sh --purge` also deletes the configured Sancho home. See [the privacy guide](privacy.md) for what that directory contains.
