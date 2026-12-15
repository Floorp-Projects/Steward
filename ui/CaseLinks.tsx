import { type CaseLink, referenceNames } from "./reference_types.ts";
const titles = {
  baseline: "再現と受入条件",
  proposal: "変更と判断",
  result: "QA 結果",
};
export default function CaseLinks(
  { issue, links }: { issue: number; links: CaseLink[] },
) {
  const workflow = links.find((l) => l.kind === "jira")?.workflow;
  const notes = links.find((l) => l.kind === "confluence")?.notes;
  return (
    <>
      <nav className="case-links" aria-label={"#" + issue + " 関連記録"}>
        {links.map(({ kind, href }) => (
          <a
            key={kind}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={"#" + issue + " " + referenceNames[kind] +
              "（新しいタブ）"}
          >
            {referenceNames[kind]}
          </a>
        ))}
      </nav>
      {workflow && (
        <p className="case-transition">
          <strong>
            {workflow === "uncertain"
              ? "Jira の状態変更を照合中"
              : "Jira の状態変更は未反映です"}
          </strong>
          <br />
          {workflow === "uncertain"
            ? "再送しないでください。"
            : "新しい進捗と承認が必要です。"}
        </p>
      )}
      {!!notes?.length && (
        <details className="case-notes">
          <summary>調査ページの掲載履歴</summary>
          <p>種類ごとの最新の掲載版です。現在の QA 判定は含みません。</p>
          <ul>
            {notes.map((n) => (
              <li key={n.event}>
                <strong>{titles[n.event]}</strong>
                <span>試行 {n.attempt} · ページ第{n.version}版</span>
                {n.event === "result" && (
                  <span>
                    {n.coverage === "formal"
                      ? "掲載時の正式合格を確認"
                      : "掲載時は未確定または不合格"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
