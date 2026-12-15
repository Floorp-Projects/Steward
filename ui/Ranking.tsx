const labels = {
  severity: "重大度",
  impact: "影響範囲",
  frequency: "発生頻度",
  workaround: "回避策",
  release: "リリース影響",
  age: "経過時間",
};
export type Breakdown = {
  score: number;
  assessed: number;
  priority: number;
  changed: boolean;
  points: Record<keyof typeof labels, number>;
};
export default function Ranking({ value }: { value: Breakdown | null }) {
  if (!value) {
    return <p className="attention">自動順位の根拠を確認できません。</p>;
  }
  const date = new Date(value.assessed).toISOString();
  return (
    <details className="ranking">
      <summary>自動順位の根拠 · P{value.priority}</summary>
      <div>
        <strong>
          合計 {value.score} 点 ・ {value.changed ? "変更" : "据え置き"}
        </strong>
        <dl>
          {(Object.keys(labels) as (keyof typeof labels)[]).map((k) => (
            <div key={k}>
              <dt>{labels[k]}</dt>
              <dd>{value.points[k]} 点</dd>
            </div>
          ))}
        </dl>
        <time dateTime={date}>
          {date.slice(0, 16).replace("T", " ")} UTC 判定
        </time>
      </div>
    </details>
  );
}
