import { setTimeout } from "node:timers/promises";

const proposal_send_wait_ms = 5000;

type ProposalButton = { scope_ref: string; source: string; target_json: string; data: string };
type ProposalSend = Omit<ProposalButton, "data"> & { buttons: readonly string[] };

export function create_telegram_proposal_sends() {
  // Core runs a single Outbox sender. Its current send remains visible through the receipt commit.
  let pending: (ProposalSend & { finished: AbortSignal }) | undefined;
  return {
    start_proposal_send(send: ProposalSend) {
      const completion = new AbortController();
      pending = { ...send, finished: completion.signal };
      return () => {
        pending = undefined;
        completion.abort();
      };
    },
    async wait_for_proposal_send_bounded(button: ProposalButton, signal: AbortSignal) {
      if (pending?.scope_ref === button.scope_ref && pending.source === button.source
        && pending.target_json === button.target_json && pending.buttons.includes(button.data)) {
        const wait = AbortSignal.any([signal, pending.finished]);
        await setTimeout(proposal_send_wait_ms, undefined, { signal: wait }).catch(error => {
          if (!wait.aborted) throw error;
        });
      }
      signal.throwIfAborted();
    },
  };
}

export type TelegramProposalSends = ReturnType<typeof create_telegram_proposal_sends>;
