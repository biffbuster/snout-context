# Development

Install dependencies with `npm ci` and run `npm run verify` from the repo root.

Keep `dist/` generated from `src/`. The plugin runs the bundle, and CI rebuilds it to catch drift. Use [troubleshooting](troubleshooting.md) to check which copy the harness is running.

Use the [evaluation guide](evaluation.md) for the classifier rubric and the [benchmark protocol](benchmark-protocol.md) for agent studies. [Release claims](claims.md) identify the build each published measurement covers.
