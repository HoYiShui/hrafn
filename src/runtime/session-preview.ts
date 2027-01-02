import { randomUUID } from "node:crypto";
import { z } from "zod";
import { run_claim } from "./run_lifecycle.js";

export const session_preview_binding = z.strictObject({
  claim: run_claim,
  model_call_ref: z.uuid(),
});

type SessionPreviewBinding = z.infer<typeof session_preview_binding>;
type Preview = { attempt: string; revision: number; text: string };
type ActivePreview = { binding: SessionPreviewBinding; preview: Preview };

export class SessionPreviews {
  private readonly inputs = new Map<string, ActivePreview>();

  get(input_ref: string): ActivePreview | undefined {
    const active = this.inputs.get(input_ref);
    return active?.preview.text ? active : undefined;
  }

  remove(input_ref: string, active: ActivePreview): void {
    if (this.inputs.get(input_ref) === active) this.inputs.delete(input_ref);
  }

  start(input_ref: string, binding: SessionPreviewBinding) {
    const active = { binding, preview: { attempt: randomUUID(), revision: 0, text: "" } };
    this.inputs.set(input_ref, active);
    return {
      publish: (text: string) => {
        if (this.inputs.get(input_ref) !== active || active.preview.text === text) return;
        active.preview = { ...active.preview, revision: active.preview.revision + 1, text };
      },
      close: () => this.remove(input_ref, active),
    };
  }
}
