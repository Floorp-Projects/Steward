import { Button } from "@chakra-ui/react";
export default function Reconsider(
  { issue, revision, proposed, locked, load }: {
    issue: number;
    revision: number;
    proposed: boolean;
    locked: boolean;
    load: (command: string, revision: number, label: string) => void;
  },
) {
  return (
    <details open={proposed}>
      <summary>#{issue} の再開提案</summary>
      <form
        className="classification reconsider"
        aria-label={"#" + issue + " 再開提案"}
        onSubmit={(e) => {
          e.preventDefault();
          const reason = new FormData(e.currentTarget).get(
            "reason",
          );
          if (
            reason && !proposed && !locked
          ) {
            load(
              "/propose #" + issue + " " + reason,
              revision,
              "#" + issue + " の再開提案",
            );
          }
        }}
      >
        <span>
          #{issue} 担当者がクローズ済み<br />
          {proposed
            ? "再開提案を記録済み"
            : "担当者に再検討を依頼します。GitHub の状態は変わりません。"}
        </span>
        {!proposed && (
          <>
            <select
              name="reason"
              aria-label={"#" + issue + " 提案理由"}
              required
              defaultValue=""
              disabled={locked}
            >
              <option value="">理由を選択</option>
              <option value="recurrence">再発</option>
              <option value="additional-info">追加情報</option>
              <option value="misclassification">誤判定</option>
            </select>
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={locked}
            >
              提案を記録する
            </Button>
          </>
        )}
      </form>
    </details>
  );
}
