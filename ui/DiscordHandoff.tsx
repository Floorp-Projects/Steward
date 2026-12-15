export type HandoffCounts = {
  owner: "legacy" | "steward";
  generation: number;
  reports: number;
  requests: number;
  replies: number;
};
export default function DiscordHandoff(
  { value }: { value: HandoffCounts | null },
) {
  if (!value) {
    return (
      <div className="discord-handoff" role="status">
        <strong className="attention">
          Discord の引継ぎ記録を確認できません
        </strong>
        <span>再送や担当変更を保留し、元の台帳と照合してください。</span>
      </div>
    );
  }
  return (
    <div
      className="discord-handoff"
      role="group"
      aria-label="Discord 引継ぎ台帳"
    >
      <strong>Discord 引継ぎ台帳</strong>
      <span>
        {value.owner === "legacy" ? "旧Bot" : "Steward"} 担当 · 世代{" "}
        {value.generation}
      </span>
      <span>添付 {value.reports} 件（参照数）</span>
      <span>未処理の依頼 {value.requests} 件</span>
      <span>未処理の返信 {value.replies} 件</span>
      <details>
        <summary>引継ぎの確認事項</summary>
        <p>
          台帳上の件数です。添付の内容と返信順は控えと照合してください。切り替え前に、現在の担当が投稿を停止し、送信結果がすべて確定したことを確認してください。
        </p>
      </details>
    </div>
  );
}
