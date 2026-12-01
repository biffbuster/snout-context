/** One line for the terminal status line, rendered from the ledger. Live counter. */
import type { DecisionRow } from "../types.js";
import { fmtTokens } from "./tokens.js";
import { harnessOf, totalsOf } from "./report.js";

export function renderStatusline(rows: DecisionRow[], mode: string): string {
  const h = harnessOf(rows);
  if (h.reads.length === 0) return "snout · watching";
  const t = totalsOf(h.reads);
  const withheld = h.classes.reduce((a, s) => a + s.withheld, 0);
  const enforced = mode === "enforce";
  const shown = enforced ? withheld : t.tokensAvoidedEst;
  const pct = t.tokensOfferedEst > 0 ? Math.round((shown / t.tokensOfferedEst) * 100) : 0;
  const tag = enforced ? "withheld" : "flagged";
  const cost = t.jevCostUsd > 0 ? ` · $${t.jevCostUsd.toFixed(4)}` : "";
  return `snout ${pct}% ${tag} · ~${fmtTokens(shown)} tok${cost}`;
}
