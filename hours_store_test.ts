import { HoursStore } from "./hours_store.ts";

const week = {
  start: "2028-02-22",
  investigation: 30,
  review: 10,
  rework: 5,
  supervision: 5,
  research: 15,
  release: 0,
};
const a = { first: week.start, last: "2028-02-29" };
const b = { first: "2028-03-14", last: "2028-03-14" };
function check(ok: boolean) {
  if (!ok) throw Error("Unexpected weekly aggregate");
}

Deno.test("個別情報・未入力・不正日付・重複・重なる週を拒否し、0 分を保持", () => {
  const store = new HoursStore();
  try {
    for (
      const input of [
        null,
        {},
        { ...week, extra: "synthetic" },
        { ...week, review: null },
        { ...week, rework: -1 },
        { ...week, release: 0.5 },
        { ...week, start: "2028-02-30" },
        { ...week, review: Number.MAX_SAFE_INTEGER },
      ]
    ) check(!store.append(input));
    check(store.append(week));
    check(!store.append({ ...week, release: 100 }));
    check(!store.append({ ...week, start: "2028-02-28" }));
    check(!store.append({ ...week, start: "2028-02-16" }));
    check(store.append({ ...week, start: a.last }));
  } finally {
    store.close();
  }
});

Deno.test("再起動をまたぐ週平均で期間外を除き、先頭・末尾・途中の欠測と前後逆転を検出", () => {
  Deno.mkdirSync(".test", { recursive: true });
  const path = Deno.makeTempFileSync({ dir: ".test" });
  let store = new HoursStore(path);
  try {
    check(store.append(week));
    check(
      store.append({
        ...week,
        start: b.first,
        investigation: 10,
        research: 45,
      }),
    );
    store.close();
    store = new HoursStore(path);
    check(!store.append(week));
    check(!store.compare(a, b).ok);
    check(!store.compare({ ...a, first: "2028-02-15", last: a.first }, b).ok);
    check(store.append({ ...week, start: "2028-03-07", review: 500 }));
    check(!store.compare({ ...a, last: "2028-03-07" }, b).ok);
    check(store.append({ ...week, start: a.last, investigation: 50 }));
    check(!store.compare(b, a).ok);
    const result = store.compare(a, b);
    if (!result.ok) throw Error(result.reason);
    check(result.beforeWeeks === 2 && result.afterWeeks === 1);
    check(result.before.maintenance === 60 && result.before.release === 0);
    check(result.difference.maintenance === -30);
    check(result.difference.researchAndRelease === 30);
  } finally {
    store.close();
    Deno.removeSync(path);
  }
});
