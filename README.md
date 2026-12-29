# @fingerprintiq/cli

Command-line companion for [FingerprintIQ](https://fingerprintiq.com). Authorize a project, write its keys to your `.env`, and check that they work, from the terminal.

## Install

```bash
npm install -g @fingerprintiq/cli
# or run on demand
npx @fingerprintiq/cli login
```

Both `fingerprintiq` and the shorter `fiq` aliases are installed.

## Quick start

```bash
fiq login              # browser auth, key saved to ~/.config/fingerprintiq/config.json
fiq init               # writes your keys to ./.env
fiq init --project "My shop" --domain shop.example   # a new project, its keys in ./.env
fiq ping               # checks the API and your key
fiq ping iq_abc123     # fetch a visitor record
fiq open dashboard     # open the web dashboard
fiq logout             # remove the saved keys
```

## Commands

| Command | What it does |
|---|---|
| `login` | Opens your browser to authorize a project, then saves a secret key and a public key. `--no-open` skips opening the browser, and so do CI and SSH; `--client-name` sets the consent label (default `fingerprintiq-cli`); `--api-key <KEY>` saves a key you already have, without the browser. `--project` and `--domain` work as with `init`. |
| `logout` | Deletes `~/.config/fingerprintiq/config.json`. The keys keep working until you revoke them in the dashboard. |
| `whoami` | Prints the masked key, where it came from, its type and its project. Exits with `1` if the API refuses the key. |
| `init` | Writes `FINGERPRINTIQ_SECRET_KEY` (for your server) and `FINGERPRINTIQ_PUBLIC_KEY` (for browser code) to `./.env`, replacing earlier values. `--file <path>` writes to another file. Warns you if git would commit the file. `--project <name>` asks for a new project: you confirm it in the browser, its keys go into this file only, and your login stays as it is. `--domain <a,b>` limits the public key to these sites. |
| `ping [visitorId]` | Checks that the API answers and accepts your key. With a visitor ID, prints that visitor as JSON. Exits with `1` on any failure. |
| `keys` | Opens the API Keys page in the dashboard. |
| `open <page>` | Opens `dashboard`, `docs`, `keys`, `mcp`, `settings`, or `home` in your browser. |
| `version` / `--version` | Prints the CLI version. |
| `help` / `--help` | Prints usage. |

## Configuration

The CLI reads its key in this order:

1. The `FINGERPRINTIQ_SECRET_KEY` environment variable, useful in CI.
2. `.env.local` or `.env` in the folder you are in. Only `ping` and `whoami` look there.
3. `~/.config/fingerprintiq/config.json` (set by `login`).

Before 0.3.0 this variable was called `FINGERPRINTIQ_API_KEY`. The CLI still reads the old name when the new one is not set, and `init` replaces it in your `.env`. Rename it in the code that reads it too.

`FINGERPRINTIQ_API_URL` overrides the API base (default `https://fingerprintiq.com`). `XDG_CONFIG_HOME` overrides the config directory.

## Why a CLI?

The dashboard works fine for one-off setup. The CLI exists so:

- AI agents (Claude Code, Cursor, Codex…) can run `fiq login` instead of curl-piping a device-code grant.
- Setting up a project takes one line: `fiq init --project "My shop"`.
- A server or CI job can check its key with `fiq ping`.

## License

MIT
