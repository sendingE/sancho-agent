# Third-party software

Sancho's own code is distributed under [MIT](../LICENSE). This source snapshot includes the locked dependency versions and applicable notices under [assets/licenses](../assets/licenses/).

| Component | Where to find its terms |
| --- | --- |
| Shortcut defaults derived from tmux | [tmux notice](../assets/licenses/tmux-copy-keys-ISC.txt) |
| Seatbelt compatibility rules adapted from [Codex](https://github.com/openai/codex/blob/38e42cdb210b6cfed3ff89728ae419492c33baf6/codex-rs/sandboxing/src/seatbelt_base_policy.sbpl) | [Sancho adaptation](../src/sandbox/seatbelt-profile.ts), [Apache-2.0](../assets/licenses/codex-Apache-2.0.txt), and [Codex NOTICE](../assets/licenses/codex-NOTICE.txt) |
| sharp and the separately installed libvips packages | [Image runtime notices](../assets/licenses/image-runtime-notices.md), [GPL](../assets/licenses/GPL-3.0.txt) and [LGPL](../assets/licenses/LGPL-3.0.txt) |
| MXC, Electron, Chromium, and other registry dependencies | Their package and upstream licenses at the versions in [pnpm-lock.yaml](../pnpm-lock.yaml) |
| mitmproxy credential runtime built by the macOS packager | [Runtime notices](../assets/licenses/mitmproxy/README.md), exact installed-package notices, Python license, Rust source-lock notices and corresponding LGPL/MPL sources are included in the built App |
| ripgrep downloaded by the local desktop packager | `COPYING`, `LICENSE-MIT`, and `UNLICENSE` are copied from the verified upstream archive into the local app |

The source snapshot has no prebuilt application or dependency binaries. A local application build includes separate third-party license files. Redistribution of a built installer requires a license review of the exact artifact, including applicable source and relinking obligations.
