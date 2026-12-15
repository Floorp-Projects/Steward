import * as summary from "./summary.ts";
export default function Flow({ metrics }: Pick<summary.Summary, "metrics">) {
  const { queues, review, activity } = summary.flowSummary(metrics);
  return (
    <section className="flow">
      <div>
        <h2>未完了案件の滞留</h2>
        <div className="scroll">
          <table className="summary" aria-label="新規・既存別の未完了案件">
            <thead>
              <tr>
                <th scope="col">区分</th>
                <th scope="col">未完了</th>
                <th scope="col">最長滞留</th>
                <th scope="col">時間不明</th>
              </tr>
            </thead>
            <tbody>
              {queues.map((q) => (
                <tr key={q.name}>
                  <th scope="row">{q.name}</th>
                  <td>{q.open} 件</td>
                  <td>{q.oldest}</td>
                  <td>{q.unknownAge} 件</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>最長滞留は、受付時刻が分かる案件の経過時間です。</p>
      </div>
      <div>
        <h2>
          初回レビュー待ちまで<small>
            平均・{metrics.firstReview.count} 件
          </small>
        </h2>
        <dl className="review-times">
          {review.map(({ label, value }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p>
          作業枠の占有時間と待機時間を集計します。人の作業時間は計測していません。
        </p>
      </div>
      <dl className="activity" aria-label="累計回数">
        {activity.map(({ label, value }) => (
          <div key={label}>
            <dt>{label}（累計）</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
