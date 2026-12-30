// Parse the full runner output before reducing it to a one-line session verdict.
export function cleanTestOutput(text: string) {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\r\n?/g, "\n");
}

export function goTestCounts(output: string) {
  const failTests = (output.match(/^\s*--- FAIL:\s+\S+/gm) ?? []).length;
  const failPkgs = (output.match(/^FAIL\t\S+/gm) ?? []).length;
  const hasFatal = /^FAIL\s*$/m.test(output) || /^panic:/m.test(output) || /^WARNING: DATA RACE\s*$/m.test(output);
  const failed = Math.max(failTests, failPkgs, hasFatal ? 1 : 0);
  // A filtered or all-skipped package can still end in "ok". Keep evidence local
  // to each package so an empty result cannot cancel a different package's pass.
  let passed = 0, passTests = 0, empty = false, verbose = false;
  for (const line of output.split("\n")) {
    if (/^testing: warning: no tests to run\s*$/.test(line)) empty = true;
    if (/^\s*(?:=== RUN\s|--- SKIP:)/.test(line)) verbose = true;
    if (/^\s*--- PASS:\s+\S+/.test(line)) passTests++;
    const ok = /^ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))(?:\s|$)/.test(line);
    if (!ok && !/^FAIL\t/.test(line)) continue;
    if (ok && !empty && !line.includes("[no tests to run]")) passed += passTests || (verbose ? 0 : 1);
    passTests = 0;
    empty = verbose = false;
  }
  return { failed, passed };
}

export function vitestCounts(output: string) {
  const filesMatch = output.match(/^\s*Test Files\s+(.+?)\s*\((\d+)\)\s*$/m);
  const testsMatch = output.match(/^\s*Tests\s+(.+?)\s*\((\d+)\)\s*$/m);
  const errorsMatch = output.match(/^\s*Errors\s+(\d+)\s+errors?\b/m);
  const filesPassed = Number(filesMatch?.[1]?.match(/\b(\d+)\s+passed\b/)?.[1] ?? 0);
  const filesFailed = Number(filesMatch?.[1]?.match(/\b(\d+)\s+failed\b/)?.[1] ?? 0);
  const testsPassed = Number(testsMatch?.[1]?.match(/\b(\d+)\s+passed\b/)?.[1] ?? 0);
  const testsFailed = Number(testsMatch?.[1]?.match(/\b(\d+)\s+failed\b/)?.[1] ?? 0);
  // Both totals must reconcile. Skips and todos account for tests but never pass them.
  const balanced = (match: RegExpMatchArray | null) => {
    if (!match?.[1]) return false;
    const seen = new Set<string>();
    let sum = 0;
    for (const part of match[1].split("|")) {
      const field = /^(\d+)\s+(passed|failed|skipped|todo)$/.exec(part.trim());
      if (!field?.[2] || seen.has(field[2])) return false;
      seen.add(field[2]);
      sum += Number(field[1]);
    }
    return sum > 0 && Number.isSafeInteger(sum) && sum === Number(match[2]);
  };
  const errors = Number(errorsMatch?.[1] ?? 0);
  const failed = Math.max(testsFailed, filesFailed) + errors;
  const complete = balanced(filesMatch) && balanced(testsMatch) && (failed > 0 || filesPassed > 0);
  return { failed, passed: complete ? testsPassed : 0 };
}
