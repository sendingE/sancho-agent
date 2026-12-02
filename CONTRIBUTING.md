# Contributing to Sancho

Use GitHub Issues for bugs and proposals. Search for a matching issue first. For a bug, include the version or commit, operating system, steps to reproduce, and expected and actual results. Use a disposable project and example inputs when sharing steps. Keep secrets, account data, and personal conversations out of reports.

Keep a pull request focused. Explain the behavior it changes and the checks you ran. Write documentation and source comments in English. Keep translations and language-test fixtures in their target languages.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

Use Apple Silicon/macOS 15 for native sandbox and desktop checks, with Rust/Cargo installed. On Linux, test the portable code paths. UI tests are disabled by default and must use `node scripts/run-desktop-ui-test.mjs --visible <test-script>` during an explicitly arranged interactive session. Native clipboard tests run only on dedicated CI. Keep test windows and synthetic data separate from personal App data.

Pull requests targeting `main` run Ubuntu on ordinary updates. Before merging changes that affect macOS, ask a maintainer to apply `macos-premerge` and verify that the Mac check passed for the current merge candidate. See [source check cadence](docs/source-check-cadence.md) for when to request it and what to rerun.

Use [private vulnerability reporting](SECURITY.md) for security issues.
