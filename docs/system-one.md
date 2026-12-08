# Local routing outcomes and System-1 providers

Completed live `snout send` runs append compact receipts to `.snout/route-outcomes.jsonl`.
Each receipt contains a timestamp, task shape, selected tier, harness, optional scrubbed
model name, exit code, pass flag, duration and estimated prompt tokens. Prompts and child
output are never ledger fields. A pass means the CLI exited with code zero; it does not
assert that the resulting work passed tests. Startup errors without an exit result have
no receipt. Recording errors are returned as `routeOutcomeError` without replacing the
child's exit code.

Routing reads the latest 200 receipts, then examines the last ten for the task shape.
Two unrecovered failures at fast establish a balanced floor; two at balanced establish
a deep floor. Two consecutive passes at the same tier reset earlier failures there.
Later failures can establish a floor again. The rule never lowers the Tier-0 recommendation.
An explicit model matching a configured tier records that tier, allowing a deliberate
cheap retry to supply recovery evidence. Without a configured model, tiers describe the
routing recommendation; the native CLI controls its default model. Tokens and tier costs
are estimates, with no billing or pricing lookup.

`snout route --stats [--json]` and `GET /api/profiles` (`routeOutcomes`) expose summaries
of the same bounded history. Routing, stats, profile reads and dry runs never create or
rewrite state. Unreadable or malformed receipts are skipped. Store and ledger symlink
escapes are refused; writes recheck containment after execution. Rotation uses the
existing 8 MiB limit and retains 5,000 recent lines.

The library exports `SystemOneProvider`, `setSystemOneProvider`, `getSystemOneProvider`
and the three `applySystemOne*` wrappers. Registration is process-local; passing null or
undefined restores the frozen `localSystemOneProvider`. Its optional methods are absent,
so default operation performs no inference, model loading or network access. Existing
explicit `RouteProvider` arguments retain their behavior.

Providers can implement any subset of synchronous `gateAmbiguous`, `rerankMemory` and
`routeTask`. Gate decisions support allow and trim only, require confidence of at least
0.85, and cannot trim inputs marked `source`. The integrated gate offers only ambiguous
bulk text formats (`log`, `csv`, `tsv`, `jsonl`, `ndjson`, `txt`); source, tests, unknown
formats and explicit Tier-0 rules retain their policy. A trim suggests an allowed bounded
read in enforce mode; an adapter unable to perform it reads normally.

The memory hook runs after local candidate admission and ranking, including SQLite FTS5
candidates. Scores order known candidate IDs only; unranked candidates retain their
original tail order. Providers receive bounded, scrubbed text copies. Unknown IDs cannot
introduce records or bypass memory visibility. Route hooks receive per-shape outcome
summaries; invalid or throwing providers fall back to calibrated local routing. No
provider configuration, download or service is enabled automatically.
