type ApprovalCounts = {
  waiting: number;
  mismatch: number;
  invalid: number;
  previous?: number;
};
function ApprovalStatus(
  { title, counts }: { title: string; counts?: ApprovalCounts | null },
) {
  if (counts === undefined) return null;
  if (counts === null) {
    return <p className="notice">{title}を取得できません。</p>;
  }
  return (
    <div className="investigations" role="group" aria-label={title}>
      <h3>{title}</h3>
      {counts.previous !== undefined && (
        <p>各機能の次の掲載候補を集計しています。</p>
      )}
      <dl className="approvalCounts">
        {Object.entries({
          承認待ち: counts.waiting,
          承認の不一致: counts.mismatch,
          記録の要確認: counts.invalid,
          既掲載分の再確認: counts.previous,
        }).map(([label, n]) =>
          n !== undefined && (
            <div key={label} data-active={n > 0}>
              <dt>{label}</dt> <dd>{n} 件</dd>
            </div>
          )
        )}
      </dl>
      {!!counts.previous && (
        <p className="notice">
          追記すると掲載済みの内容も再送されます。過去の承認と出典を確認してください。
        </p>
      )}
    </div>
  );
}
export type PublicationCounts = {
  jiraWorkflow?: { uncertain: number; rejected: number };
  investigations?: ApprovalCounts | null;
  knowledge?: ApprovalCounts | null;
  priorities?: ApprovalCounts | null;
};
export default function PublicationStatus(
  { data }: { data: PublicationCounts },
) {
  return (
    <>
      {data.jiraWorkflow &&
        (data.jiraWorkflow.uncertain > 0 ||
          data.jiraWorkflow.rejected > 0) &&
        (
          <div
            className="investigations workflow-status"
            role="status"
            aria-labelledby="workflow-title"
          >
            <h3 id="workflow-title">Jira のステータス変更</h3>
            <p>
              このページで Jira
              を閲覧できる案件が対象です。進捗コメントは含みません。
            </p>
            <dl className="approvalCounts">
              <div data-active={data.jiraWorkflow.uncertain > 0}>
                <dt>照合待ち</dt>
                <dd>{data.jiraWorkflow.uncertain} 件</dd>
              </div>
              <div data-active={data.jiraWorkflow.rejected > 0}>
                <dt>未反映確定</dt>
                <dd>{data.jiraWorkflow.rejected} 件</dd>
              </div>
            </dl>
            {data.jiraWorkflow.uncertain > 0 && (
              <p>
                照合待ちの変更は再送せず、元の実行先で変更履歴と受領記録を確認してください。
              </p>
            )}
            {data.jiraWorkflow.rejected > 0 && (
              <p>
                未反映確定後は、新しい進捗記録と承認が必要です。
              </p>
            )}
          </div>
        )}
      <ApprovalStatus
        title="閲覧できる調査記録の掲載状況"
        counts={data.investigations}
      />
      <ApprovalStatus
        title="閲覧できる機能別知識の掲載状況"
        counts={data.knowledge}
      />
      <ApprovalStatus
        title="Jira への優先度変更理由の掲載状況"
        counts={data.priorities}
      />
    </>
  );
}
