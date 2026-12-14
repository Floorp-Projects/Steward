import { fields, validWeek } from "./hours.ts";
import { HoursStore } from "./hours_store.ts";

const invalid = { ok: false, reason: "input" } as const;
export function runHours(args: string[], path = "steward-hours.sqlite") {
  const [action, start, ...values] = args;
  let store: HoursStore | undefined;
  try {
    if (action === "add") {
      if (values.length !== fields.length) return invalid;
      const entries = values.map((value) => {
        const match = /^([a-z]+)=(0|[1-9][0-9]*)$/.exec(value);
        return match ? [match[1], Number(match[2])] : ["", NaN];
      });
      const week = { start, ...Object.fromEntries(entries) };
      if (!validWeek(week)) return invalid;
      store = new HoursStore(path);
      const saved = store.append(week);
      if (!saved && !store.matches(week)) {
        return { ok: false, reason: "overlap" } as const;
      }
      return { ok: true, saved, start } as const;
    }
    if (action !== "compare" || args.length !== 5) return invalid;
    const beforeRange = { first: start, last: values[0] },
      afterRange = { first: values[1], last: values[2] };
    if (!args.slice(1).every((v) => /^\d{4}-\d{2}-\d{2}$/.test(v))) {
      return invalid;
    }
    store = new HoursStore(path, true);
    const result = store.compare(beforeRange, afterRange);
    if (!result.ok) return result;
    return { ...result, beforeRange, afterRange, unit: "minutes" } as const;
  } catch {
    return { ok: false, reason: "database" } as const;
  } finally {
    store?.close();
  }
}

if (import.meta.main) {
  const result = runHours(Deno.args);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) Deno.exitCode = 1;
}
