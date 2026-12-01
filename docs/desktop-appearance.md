# Desktop appearance

Open **Appearance** at the right end of the workbench toolbar, or choose **View → Appearance**. **System** follows macOS. **Light** and **Dark** use Sancho’s own palette. Nord, Tokyo Night, Catppuccin Mocha, and Gruvbox apply terminal-inspired colors to the workbench, Context Tray, and dialogs. Each preview uses the same color tokens as the app.

The live choice applies across the two windows without losing drafts or reloading the renderer. Sancho saves it for the next launch. The session sidebar toggle sits next to the workspace name. Collapse the sidebar when a split needs extra width. The full name and working directory remain available in each pane title’s tooltip when the visible title is shortened.

## Layout and color decisions

- The session sidebar, workspace tabs, and pane headers provide different levels of navigation. With a single pane, the conversation and composer share a centered reading width. With splits, each pane keeps independent scrolling and a quiet focus border. The header stacks its controls when a narrow split needs the room. Codex’s project-and-thread navigation motivated the visual hierarchy, and cmux’s pane layout and collapsible sidebar informed the controls. [Codex desktop](https://chatgpt.com/codex/) · [cmux concepts](https://cmux.com/docs/concepts)
- The workspace tools share one toolbar. A pane’s frequently used controls sit together as icons, with keyboard focus and accessible names. Context attachments and the model route stay next to the draft. Antigravity’s compact prompt controls and contextual detail informed this grouping. [Antigravity Agent side panel](https://antigravity.google/docs/agent-side-panel)
- Sancho Light and Dark use neutral surfaces with a restrained rust accent. The four community palettes each adapt selected base, text, and accent colors to dialogs, selection, warnings, and other interface states. [Nord](https://www.nordtheme.com/docs/colors-and-palettes/) · [Tokyo Night](https://github.com/tokyo-night/tokyo-night-vscode-theme) · [Catppuccin](https://github.com/catppuccin/palette) · [Gruvbox](https://github.com/morhetz/gruvbox)
- Appearance is a desktop preference in `ui/appearance.json` within the Sancho data directory. It lives separately from saved pane layouts. The desktop owns the preference and sends the resolved theme to each renderer. CSS applies it without involving the Agent runtime.

## Visual review

The images show the built renderer with sample conversations and a fixture bridge in Chromium. The macOS Source checks workflow separately launches the actual Electron windows with a disposable Sancho profile and saves its screenshots as the `workbench-appearance-macos` artifact.

![Light workbench with two separate sessions and an attached test reference](images/sancho-workbench.png)

![Dark workbench showing split panes and the focused conversation](images/sancho-workbench-dark.png)

![Appearance dialog showing the built-in themes and terminal palettes](images/sancho-appearance.png)

The visual check includes a long Chinese session title and model route in a 920 × 640 window, plus the Context Tray at 300 × 350. The native acceptance script checks that themes apply across the workbench and tray, including a switch while the tray is hidden. It checks that split controls, the attachment button, and Send remain visible at the supported minimum dimensions. The preference tests cover invalid or missing records, failed writes, and system theme resolution.
