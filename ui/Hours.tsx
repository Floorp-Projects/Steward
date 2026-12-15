import { useState } from "react";
import { Button } from "@chakra-ui/react";
import { compareHours, fields, parseWeek, type Week } from "./hours.ts";
import "./hours.css";

const labels = {
  investigation: "調査",
  review: "レビュー",
  rework: "手直し",
  supervision: "AI 監督",
  research: "研究開発",
  release: "リリース",
  maintenance: "保守合計",
  researchAndRelease: "研究開発・リリース合計",
};
const groups = ["maintenance", "researchAndRelease", ...fields] as const;
const format = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 2 });
const minutes = (value: number) => format.format(value) + " 分";

function Compare({ weeks }: { weeks: Week[] }) {
  const [ranges, setRanges] = useState(["", "", "", ""]);
  const selected = ranges.every((date) => weeks.some((w) => w.start === date));
  const slice = (i: number) =>
    weeks.filter((w) => w.start >= ranges[i] && w.start <= ranges[i + 1]);
  const comparison = compareHours(slice(0), slice(2));
  return (
    <>
      <h3>導入前後の週平均</h3>
      <p>
        同じ対象者と分類で記録した期間を選びます。両端の週を含み、導入作業の期間は除外できます。
      </p>
      <div className="weekly-grid">
        {[
          "導入前の最初の週",
          "導入前の最後の週",
          "導入後の最初の週",
          "導入後の最後の週",
        ].map((label, i) => (
          <label key={label}>
            {label}
            <select
              value={weeks.some((w) => w.start === ranges[i]) ? ranges[i] : ""}
              onChange={(e) =>
                setRanges(ranges.map((v, j) =>
                  j === i || (i % 2 === 0 && j === i + 1 && !v)
                    ? e.target.value
                    : v
                ))}
            >
              <option value="">週を選択</option>
              {weeks.map((w) => <option key={w.start}>{w.start}</option>)}
            </select>
          </label>
        ))}
      </div>
      {!selected
        ? <p>導入前と導入後の週を選ぶと、週平均と差を表示します。</p>
        : !comparison.ok
        ? (
          <p role="alert">
            {comparison.reason === "interval"
              ? "期間内に未登録の週があります。欠測を 0 分として扱わず、比較を保留します。"
              : comparison.reason === "minutes"
              ? "集計できる分数の範囲を超えました。"
              : "導入前と導入後が重ならないように、週を古い順に選んでください。"}
          </p>
        )
        : (
          <div aria-live="polite">
            <p>
              導入前 {comparison.beforeWeeks} 週 ・ 導入後{" "}
              {comparison.afterWeeks} 週。差は導入後から導入前を引いた値です。
            </p>
            <dl className="weekly-stats">
              {groups.map((key) => {
                const delta = comparison.difference[key];
                return (
                  <div key={key}>
                    <dt>{labels[key]}</dt>
                    <dd>
                      <span>前 {minutes(comparison.before[key])}</span>
                      <span>後 {minutes(comparison.after[key])}</span>
                      <strong>差 {delta > 0 ? "+" : ""}{minutes(delta)}</strong>
                    </dd>
                  </div>
                );
              })}
            </dl>
          </div>
        )}
    </>
  );
}

export type HoursProps = {
  weeks: Week[] | null;
  disabled: boolean;
  revision: number;
  send: (command: string, revision: number, description: string) => void;
};
export default function Hours({ weeks, disabled, revision, send }: HoursProps) {
  const [start, date] = useState("");
  const [values, set] = useState(fields.map(() => ""));
  const [confirmed, confirm] = useState(false);
  const entries = fields.map((k, i) => k + "=" + values[i]);
  const week = parseWeek(start, entries);
  const existing = weeks?.find((w) =>
    Math.abs(Date.parse(w.start) - Date.parse(start)) < 604800000
  );
  const same = existing && week && existing.start === start &&
    fields.every((k) => existing[k] === week[k]);
  const [lookup, selectWeek] = useState("");
  const stored = weeks?.find((w) => w.start === lookup);
  const ready = week && !existing && confirmed && !disabled;

  return (
    <section className="outcomes weekly" aria-label="週次工数">
      <details>
        <summary>
          週次工数 <span>{weeks ? weeks.length + " 週分" : "取得失敗"}</span>
        </summary>
        {weeks === null
          ? <p role="alert">台帳を読み込めません。更新して確認してください。</p>
          : (
            <>
              <h3>1 週間の工数を登録</h3>
              <p>
                全担当者の合計を分単位で入力します。作業がなかった項目には 0
                を入力してください。
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (ready) {
                    send(
                      "/hours " + start + " " + entries.join(" "),
                      revision,
                      "週次工数の登録",
                    );
                  }
                }}
              >
                <fieldset disabled={disabled}>
                  <label>
                    週の開始日<input
                      type="date"
                      required
                      value={start}
                      onChange={(e) => {
                        date(e.target.value);
                        confirm(false);
                      }}
                    />
                  </label>
                  <div className="weekly-grid">
                    {fields.map((key, i) => (
                      <label key={key}>
                        {labels[key]}（分）<input
                          required
                          inputMode="numeric"
                          pattern="0|[1-9][0-9]*"
                          maxLength={16}
                          autoComplete="off"
                          value={values[i]}
                          onChange={(e) => {
                            set(
                              values.map((old, j) =>
                                i === j ? e.target.value : old
                              ),
                            );
                            confirm(false);
                          }}
                        />
                      </label>
                    ))}
                  </div>
                  {existing
                    ? (
                      <p role="status">
                        {same ? "この内容は登録済みです。" : existing.start +
                          " 開始の登録と重なります。上書きはできません。"}
                      </p>
                    )
                    : !week && start && values.every(Boolean)
                    ? (
                      <p role="alert">
                        開始日と各項目を確認してください。分数は 0
                        以上の整数で入力します。
                      </p>
                    )
                    : null}
                  <label className="spec-check">
                    <input
                      type="checkbox"
                      disabled={!week || !!existing}
                      checked={confirmed && !existing}
                      onChange={(e) => confirm(e.target.checked)}
                    />対象週と 6 項目を確認しました。登録後は変更できません。
                  </label>
                  <Button
                    type="submit"
                    bg="#08685f"
                    color="white"
                    _hover={{ bg: "#064e47" }}
                    disabled={!ready}
                  >
                    工数を登録する
                  </Button>
                </fieldset>
              </form>
              {weeks.length > 0 && (
                <>
                  <h3>登録内容の確認</h3>
                  <label>
                    登録済みの週<select
                      value={stored?.start ?? ""}
                      onChange={(e) => selectWeek(e.target.value)}
                    >
                      <option value="">週を選択</option>
                      {weeks.map((w) => (
                        <option key={w.start}>{w.start}</option>
                      ))}
                    </select>
                  </label>
                  {stored && (
                    <dl className="weekly-record">
                      {fields.map((k) => (
                        <div key={k}>
                          <dt>{labels[k]}</dt>
                          <dd>{minutes(stored[k])}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </>
              )}
              {weeks.length >= 2
                ? <Compare weeks={weeks} />
                : <p>2 週以上登録すると導入前後を比較できます。</p>}
            </>
          )}
      </details>
    </section>
  );
}
