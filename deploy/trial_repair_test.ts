import { verify } from "./trial_repair.ts";
Deno.test("Only the independently tested nullish edit can leave the worker", () => {
  if (
    verify("??\n") !==
      "export function restore(saved, fallback) { return saved ?? fallback; }"
  ) throw Error();
  for (
    const bad of [
      "",
      "&&",
      "||",
      "??;",
      "??\nnew code",
      "\u0000??",
      "return saved ?? fallback",
    ]
  ) {
    let ok = false;
    try {
      verify(bad);
    } catch {
      ok = true;
    }
    if (!ok) throw Error("Accepted invalid edit");
  }
});
