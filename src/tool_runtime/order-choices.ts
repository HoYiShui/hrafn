import type { DatabaseSync } from "node:sqlite";
import type { OrderSelection } from "../contracts/order-proposals.js";
import { refuse_session_command, type SessionInput } from "../contracts/session.js";
import { record_order_confirmation } from "../trading/order-proposals.js";

type Refusal = ReturnType<typeof refuse_session_command>;

export function record_order_choices(db: DatabaseSync, input: SessionInput, selections: OrderSelection[], barrier?: Refusal) {
  function record(refusal?: Refusal) {
    return selections.map(selection => record_order_confirmation(db, input, selection, {
      ...(refusal && { refusal }),
      request_id: JSON.stringify(["session_tool", input.input_ref, selection.view_ref, selection.decision, selection.item_refs.toSorted()]),
    }));
  }

  // A business refusal returns normally. Undo sibling effects before saving a refusal for the whole group.
  db.exec("SAVEPOINT order_choices");
  const choices = record(barrier);
  const invalid = choices.some(result => !result.decision_ref);
  const refused = choices.find(result => result.state === "refused");
  const partial = refused && choices.some(result => result.state !== "refused");
  if (invalid || partial) db.exec("ROLLBACK TO order_choices");
  db.exec("RELEASE order_choices");
  if (invalid) return null;
  if (refused) {
    const text = `本次整组选择均未生效。${refused.text}`;
    return { choices: partial ? record(refuse_session_command(refused.reason, text)) : choices, text };
  }

  const positions = db.prepare(`SELECT group_concat(v.ordinal+1,'、' ORDER BY v.ordinal) ordinals
    FROM proposal_decision_items d JOIN proposal_view_items v ON v.view_id=d.view_id AND v.item_id=d.item_id
    WHERE d.decision_id=?`);
  const text = choices.map(result => {
    if (result.state === "refused") return result.text;
    const selected = positions.get(result.decision_ref);
    return `展示 ${result.view_ref} 第 ${selected?.ordinals} 项，${result.text}`;
  }).join("\n");
  return { choices, text };
}
