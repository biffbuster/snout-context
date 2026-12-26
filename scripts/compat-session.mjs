// Native Claude builds may store strings separately. Read the published hook
// type instead of looking for a particular serialization of the source list.
export function missingSessionSources(types) {
  const hook = /\btype\s+SessionStartHookInput\s*=\s*(?:BaseHookInput\s*&\s*)?\{([^}]*)\}/.exec(types)?.[1];
  const source = hook?.match(/(?:^|;)\s*source\s*:\s*([^;]+)/)?.[1];
  if (!source) throw new Error("Could not read SessionStartHookInput.source in sdk.d.ts");
  const values = source.split("|").map(value => value.trim().match(/^(['"])([^'"]+)\1$/)?.[2]);
  return ["startup", "resume", "clear", "compact"].filter(value => !values.includes(value));
}
