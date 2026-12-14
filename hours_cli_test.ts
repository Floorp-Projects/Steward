import { runHours } from "./hours_cli.ts";
function check(value: unknown): asserts value {
  if (!value) throw Error("Unexpected hours command result");
}
const minutes = [
  "review=20",
  "investigation=50",
  "supervision=0",
  "rework=20",
  "research=90",
  "release=10",
];
Deno.test("週次工数は指定した六項目だけを受け取り、入力エラーや未作成台帳の照会では書き込まない", () => {
  const path = ".test/hours-" + crypto.randomUUID() + ".sqlite";
  for (
    const args of [
      ["add", "2026-02-29", ...minutes],
      ["add", "2026-01-01", ...minutes, "private=name"],
      ["add", "2026-01-01", ...minutes.slice(1), "release=20"],
      ["add", "2026-01-01", ...minutes.slice(1), "review=1.5"],
      ["add", "2026-01-01", ...minutes.slice(1), "review="],
      ["add", "2026-01-01", ...minutes.slice(1), "review=9007199254740991"],
      ["compare", "2026-01-01", "2026-01-01", "2026-02-05", "2026-02-12"],
    ]
  ) {
    const result = runHours(args, path);
    check(!result.ok && !JSON.stringify(result).includes("private"));
  }
  try {
    Deno.statSync(path);
    throw Error("Unexpected database");
  } catch (e) {
    check(e instanceof Deno.errors.NotFound);
  }
});
Deno.test("入力結果が消失しても同じ週は一度だけ。異なる再入力と欠測を拒否し、対象期間と週平均差を出力", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  const add = (date: string, values = minutes) =>
    runHours(["add", date, ...values], path);
  const compare = () =>
    runHours([
      "compare",
      "2026-01-01",
      "2026-01-08",
      "2026-02-05",
      "2026-02-05",
    ], path);
  try {
    check(add("2026-01-01").ok);
    const again = add("2026-01-01", minutes.toReversed());
    check(again.ok && "saved" in again && !again.saved);
    check(!add("2026-01-01", ["review=10", ...minutes.slice(1)]).ok);
    check(!add("2026-01-02").ok);
    check(add("2026-02-05", ["review=0", ...minutes.slice(1)]).ok);
    check(!compare().ok);
    check(add("2026-01-08").ok);
    const report = compare();
    check(
      report.ok && "difference" in report && report.beforeWeeks === 2 &&
        report.afterWeeks === 1 &&
        report.difference.maintenance === -20 &&
        report.after.researchAndRelease === 100 && report.unit === "minutes",
    );
  } finally {
    Deno.removeSync(path);
  }
});
