import { z } from "zod";
import { annotation, chart_context, is_annotation_price_valid } from "./session-dialogue.js";

const revision = z.int().positive();
const workspace_position = z.int().nonnegative();
const query_position = z.string().regex(/^\d+$/).transform(Number).pipe(workspace_position);

export const workspace_value = z.strictObject({
  instrument: chart_context.shape.instrument,
  interval: chart_context.shape.interval,
  as_of_ms: chart_context.shape.as_of_ms,
  annotation,
  source: z.strictObject({ drawing_ref: z.uuid(), revision }).optional(),
  submitted: z.strictObject({ event_ref: z.uuid(), annotation_index: workspace_position }).optional(),
}).refine(value => is_annotation_price_valid(value.annotation, value.instrument), {
  path: ["annotation"], message: "Invalid price precision for the annotation instrument",
});
export type WorkspaceValue = z.infer<typeof workspace_value>;

const operation_identity = z.strictObject({
  op_id: z.uuid(), annotation_ref: z.uuid(), expected_revision: workspace_position,
});
export const workspace_operation = z.discriminatedUnion("kind", [
  operation_identity.extend({ kind: z.literal("put"), value: workspace_value }),
  operation_identity.extend({ kind: z.literal("delete") }),
]);

export type WorkspaceItem = {
  op_id: string;
  annotation_ref: string;
  revision: number;
  cursor: number;
} & ({ deleted: true } | { deleted: false; value: WorkspaceValue });

export const workspace_changes_query = z.strictObject({ after: query_position });
export const workspace_watches_query = z.strictObject({ event_ref: z.uuid(), annotation_index: query_position });
