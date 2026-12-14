import { useEffect, useState } from "react";

const labels = {
  positive: "契約内の残量あり",
  exhausted: "契約内の残量なし",
  inactive: "契約が無効",
  paid: "追加課金が有効なため利用不可",
  invalid: "利用条件を確認できません",
};
export type QuotaObservation = {
  observed: number;
  expires: number;
  expired: boolean;
  outcome: keyof typeof labels;
};
function timestamp(ms: number) {
  const iso = new Date(ms).toISOString();
  return <time dateTime={iso}>{iso.slice(0, 19).replace("T", " ")} UTC</time>;
}
export function QuotaReport({ data }: { data: QuotaObservation | null }) {
  const until = data?.expires ?? 0;
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!until || until <= Date.now()) return;
    const timer = globalThis.setTimeout(
      () => setElapsed(until),
      Math.max(0, until - Date.now()),
    );
    return () => globalThis.clearTimeout(timer);
  }, [until]);
  const expired = data?.expired || elapsed === until || until <= Date.now();
  return (
    <div role="group" aria-label="契約枠の最終確認" className="investigations">
      <h3>契約枠の最終確認</h3>
      {data
        ? (
          <>
            <p>
              <strong>{labels[data.outcome]}</strong>（確認時点）
            </p>
            <p>確認日時&#x3000;{timestamp(data.observed)}</p>
            <p>確認期限&#x3000;{timestamp(until)}</p>
            {expired
              ? (
                <p className="notice">
                  確認期限を過ぎています。「更新」で最新の記録を確認してください。
                </p>
              )
              : <p>着手には別途確認が必要です。</p>}
          </>
        )
        : <p className="notice">契約枠の確認記録を取得できません。</p>}
    </div>
  );
}
