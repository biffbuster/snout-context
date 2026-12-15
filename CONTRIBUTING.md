# Contributing

Thanks for helping. Bug reports, small fixes and measured improvements are all welcome.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the approach.
- Report security problems privately, as [SECURITY.md](SECURITY.md) describes, not in an issue.

## Making a change

1. Fork the repo and create a branch.
2. Install with `npm ci`. The source is in `src/`; `dist/` is the built bundle and is committed.
3. Make the change with a test in `test/`. Tests make no network calls.
4. Run `npm run verify` from the repo root (use PowerShell on Windows).
5. Include the rebuilt `dist/` in the pull request against `main`.

See [Architecture](docs/architecture.md) for the module map, [Release claims](docs/claims.md) for verified checks, and our [Code of Conduct](CODE_OF_CONDUCT.md).

## Changes to Snout's behavior

- Every change must work for both Claude Code and Codex, or say plainly which agent it covers.
- Snout must never block or alter a read it is unsure about. When in doubt, the read goes through.
- Nothing may leave the user's machine by default. Network features stay opt-in.

## Numbers and claims

For a claim about cost, tokens or recall, use the scope and evidence in [release claims](docs/claims.md).
