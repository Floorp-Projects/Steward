// Restricted demonstration. No evaluation of model-provided code.
export const report =
  "Synthetic JavaScript regression. function restore(saved, fallback) { return saved || fallback; } must preserve explicit false, 0 and empty string. Only null and undefined should use fallback. Return exactly the replacement binary operator (two punctuation characters), no formatting or explanation.";

export function verify(answer: string) {
  if (!["??", "||", "&&"].includes(answer.trim())) {
    throw Error("Unrecognized edit");
  }
  const test = (restore: (value: unknown, fallback: unknown) => unknown) => {
    let failures = 0;
    for (const v of [false, 0, "", null, undefined, true, 12, "open"]) {
      const expected = v === null || v === undefined ? "default" : v;
      if (!Object.is(restore(v, "default"), expected)) failures++;
    }
    return failures;
  };
  if (test((a, b) => a || b) !== 3) throw Error("Baseline mismatch");
  const edit = answer.trim();
  const failures = test((a, b) =>
    edit === "??" ? a ?? b : edit === "&&" ? a && b : a || b
  );
  if (failures !== 0) throw Error("Regression");
  return "export function restore(saved, fallback) { return saved " + edit +
    " fallback; }";
}
