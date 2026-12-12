const authority_fields = ["principal", "authorization", "authorized", "source", "source_event_id", "scope_ref"];

export function has_self_reported_authority(value: unknown): boolean {
  return typeof value === "object" && value !== null
    && authority_fields.some((field) => Object.hasOwn(value, field));
}
