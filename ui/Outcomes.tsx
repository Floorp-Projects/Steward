import type { HoursProps } from "./Hours.tsx";
import { Button } from "@chakra-ui/react";
import { lazy, Suspense } from "react";
import type { OutcomeReport } from "./outcome_types.ts";
const Hours = lazy(() =>
  import("./Hours.tsx").catch(() => ({
    default: () => (
      <p role="status">
        週次工数を読み込めません。ページを再読み込みしてください。
      </p>
    ),
  }))
);
// Keep operational controls usable when a previously deployed bundle has
// been retired while this tab was open.
const Month = lazy(() =>
  import("./Month.tsx").catch(() => ({
    default: () => (
      <p className="notice">
        月別集計の表示を読み込めません。ページを再読み込みしてください。
      </p>
    ),
  }))
);
export function Outcomes(
  { data, busy, change, hours }: {
    hours?: HoursProps;
    data?: OutcomeReport | null;
    busy: boolean;
    change: (month?: string) => void;
  },
) {
  const open = data !== undefined;
  return (
    <>
      <section className="outcomes">
        <h2>
          初回応答・再開・回帰
          <Button
            size="sm"
            variant="outline"
            aria-expanded={open}
            disabled={busy}
            onClick={() => change(open ? undefined : "current")}
          >
            {open ? "月別集計を閉じる" : "月別集計を開く"}
          </Button>
        </h2>
        {data === null && (
          <p className="notice">
            月別集計を取得できません。更新して再確認してください。
          </p>
        )}
        {data && (
          <Suspense fallback={<p>月別集計を読み込んでいます…</p>}>
            <Month key={data.start} report={data} busy={busy} change={change} />
          </Suspense>
        )}
      </section>
      {hours && (
        <Suspense fallback={<p>工数を読み込んでいます…</p>}>
          <Hours {...hours} />
        </Suspense>
      )}
    </>
  );
}
