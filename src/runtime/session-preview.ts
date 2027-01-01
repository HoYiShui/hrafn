import { randomUUID } from "node:crypto";
import { z } from "zod";
import { run_claim } from "./run_lifecycle.js";

export const session_preview_binding = z.strictObject({
  claim: run_claim,
  model_call_ref: z.uuid(),
  continuation: z.string().min(1).optional(),
});

type SessionPreviewBinding = z.infer<typeof session_preview_binding>;
type Preview = { attempt: string; revision: number; text: string };
type ActivePreview = { binding: SessionPreviewBinding; preview: Preview; expiry?: NodeJS.Timeout };

export class SessionPreviews {
  private readonly inputs = new Map<string, ActivePreview>();

  get(input_ref: string): ActivePreview | undefined {
    const active = this.inputs.get(input_ref);
    return active?.preview.text ? active : undefined;
  }

  remove(input_ref: string, active: ActivePreview): void {
    clearTimeout(active.expiry);
    if (this.inputs.get(input_ref) === active) this.inputs.delete(input_ref);
  }

  clear(input_ref: string): void {
    const active = this.inputs.get(input_ref);
    if (active) this.remove(input_ref, active);
  }

  start(input_ref: string, binding: SessionPreviewBinding) {
    this.clear(input_ref);
    const active: ActivePreview = { binding, preview: { attempt: randomUUID(), revision: 0, text: "" } };
    this.inputs.set(input_ref, active);
    return {
      publish: (text: string) => {
        if (this.inputs.get(input_ref) !== active || active.expiry || active.preview.text === text) return;
        active.preview = { ...active.preview, revision: active.preview.revision + 1, text };
      },
      // A disconnected client may never poll the terminal result. Bound retention
      // by this claim even in that case. Each read still checks current authority.
      retain_until_reply: (continuation = false) => {
        if (this.inputs.get(input_ref) !== active || active.expiry) return;
        const remaining = binding.claim.lease_expires_at_ms - Date.now();
        if (!active.preview.text || remaining <= 0) return this.remove(input_ref, active);
        if (continuation) active.binding = { ...binding, continuation: active.preview.text };
        active.expiry = setTimeout(() => this.remove(input_ref, active), remaining).unref();
      },
      close: () => this.remove(input_ref, active),
    };
  }
}
