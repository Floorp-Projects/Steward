import { useState } from "react";
import { Button } from "@chakra-ui/react";
import { reasonProblem } from "./decision_input.ts";
import {
  deliveryEvents,
  type DeliveryException,
  serviceNames,
} from "./delivery_types.ts";
type Props = {
  items: DeliveryException[];
  locked: boolean;
  send: (command: string, revision: number, label: string) => void;
};
function RetryDelivery(
  { item, locked, send }: { item: DeliveryException } & Omit<Props, "items">,
) {
  const [confirmed, confirm] = useState(false);
  const [reason, setReason] = useState("");
  const command = "/redeliver #" + item.issue + " " + item.source + " " +
    reason.trim();
  const problem = reasonProblem(command, reason);
  const ready = !locked && !!item.source && confirmed && reason.trim() &&
    !problem;
  return (
    <form
      className="spec-choice"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) {
          send(
            command,
            item.revision,
            serviceNames[item.target] + " #" + item.issue + " の配信再試行",
          );
        }
      }}
    >
      <fieldset disabled={locked}>
        <p>
          未送信が確定し、試行上限に達しました。次の巡回から通常の配信条件を再確認し、最大
          3 回まで試行します。
        </p>
        <label className="spec-check">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => confirm(e.target.checked)}
          />宛先と未送信の原因、解消状況を確認済み
        </label>
        <label>
          配信を再試行する理由<input
            type="text"
            autoComplete="off"
            value={reason}
            required
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        {problem && <p role="alert">{problem}</p>}
        <Button
          disabled={!ready}
          type="submit"
          bg="#08685f"
          color="white"
          _hover={{ bg: "#064e47" }}
        >
          再試行を予約する
        </Button>
      </fieldset>
    </form>
  );
}
export default function DeliveryReview({ items, locked, send }: Props) {
  return (
    <div
      className="investigations"
      role="group"
      aria-label="配信の確認が必要な案件"
    >
      <h3>配信の確認が必要な案件（このページに {items.length} 件）</h3>
      {items.map((item) => {
        const label = serviceNames[item.target] + " #" + item.issue + " ・ " +
          deliveryEvents[item.kind];
        return (
          <div className="delivery-item" key={item.source ?? item.reservation}>
            <strong>{label}</strong>{" "}
            <span>予約 {item.reservation} ・ 試行 {item.tries} 回</span>
            {item.source
              ? <RetryDelivery item={item} locked={locked} send={send} />
              : (
                <p>
                  {item.state === "withdrawn"
                    ? "取り下げ済みです。送信結果の照合だけを続け、再送しません。"
                    : item.state === "uncertain"
                    ? "送信結果の照合待ちです。未送信が確定するまで再送できません。"
                    : "未送信が確定しました。試行上限の解除条件を確認できません。"}
                </p>
              )}
          </div>
        );
      })}
    </div>
  );
}
