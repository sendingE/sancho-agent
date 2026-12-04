# Sancho

Sancho is a local AI agent workbench for developers on macOS.

[Quickstart](#quickstart) · [Desktop workbench guide](docs/desktop-workbench-guide.md)

## Why Sancho?

Developers move between writing a change, investigating a failure, and verifying a fix. Sancho is designed to keep that work in one place. Give each task its own session, bring the references you choose into another conversation, and pick up an unfinished task when you return.

## How it works

Say you're improving a search page. A test finds that queries with no matches leave the results area blank.

![Sancho with two search-related sessions side by side and a saved test failure attached to a draft](docs/images/sancho-workbench.png)

### Work side by side

Use the left pane to work on the empty state and the right pane to investigate the failing test. Both sessions stay visible, so you can follow the investigation without losing your place in the implementation.

### Reuse context across sessions

Save the test failure from the right pane to the **Context Tray**, then insert it into the left pane's draft. You can review what the draft includes before sending it. The tray can also hold screenshots and other images.

### Pick up where you left off

Leave a draft asking for a regression test. When you reopen Sancho, the conversations, unsent draft, and split layout are restored so you can continue from there.

## Quickstart

This preview runs from source. Use an Apple Silicon Mac running **macOS 15 or newer**, Node.js 24 or newer, pnpm 10.30.3, and Rust with Cargo.

```sh
git clone https://github.com/sendingE/sancho-agent.git
cd sancho-agent
pnpm install --frozen-lockfile
pnpm desktop
```

Choose a project folder from **New session**, then open **Model connections** to configure a model and send your first task. English is the default. You can switch to Simplified Chinese from the **Language** menu.

## Models and extensions

- **Models.** Use [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) where the account and app are eligible, or connect with a supported provider's API key. Set a default for new sessions. Each pane shows its current provider, model, and reasoning effort beside Send.
- **Extensions.** Open **Extensions** to manage Skills and Model Context Protocol (MCP) servers. Review the project configuration and trust the workspace before enabling project extensions. See [extension setup](docs/sancho-installation.md#skills-and-mcp).

The CLI shares the desktop runtime:

```sh
pnpm sancho providers list
pnpm sancho chat --help
```

Sessions and drafts are stored locally. The selected provider receives the context Sancho includes with each model request. See [privacy and network activity](docs/privacy.md) for details.

## Documentation

- [Installation and development](docs/sancho-installation.md)
- [Desktop workbench guide](docs/desktop-workbench-guide.md)
- [Desktop appearance](docs/desktop-appearance.md)
- [Use external agents](docs/workbench-external-agents.md)
- [Desktop and runtime architecture](docs/sancho-desktop-runtime.md)
- [Contributing](CONTRIBUTING.md)
- [Security reports](SECURITY.md)

## License

Sancho's own application and runtime code use the [MIT License](LICENSE). Third-party files and dependencies retain their own licenses. See [third-party notices](docs/third-party.md).
