import type { JSONSchema } from "zod/v4/core";

export type Schema = JSONSchema.JSONSchema;
export type ModelTool = { name: string; description: string; input_schema: Schema & { type: "object" } };

export function get_schema_object(value: JSONSchema._JSONSchema | JSONSchema._JSONSchema[] | undefined) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

export function get_schema_variants(schema: Schema | undefined): Schema[] {
  return schema ? schema.oneOf ?? schema.anyOf ?? [schema] : [];
}

export function get_schema_variant(schema: Schema | undefined, field: string, value: string) {
  return get_schema_variants(schema).find(variant => {
    const property = get_schema_object(variant.properties?.[field]);
    return property?.const === value || property?.enum?.includes(value);
  });
}

export function has_schema_field(schema: Schema | undefined, field: string) {
  return get_schema_variants(schema).some(variant => Object.hasOwn(variant.properties ?? {}, field));
}

export function get_model_memory_capabilities(schema: Schema | undefined) {
  const variants = get_schema_variants(schema);
  const quoted = variants.filter(variant => has_schema_field(variant, "quote")
    && get_schema_variant(get_schema_object(get_schema_object(variant.properties?.sources)?.items), "kind", "current_input"));
  const targets = variants.flatMap(variant => get_schema_variants(get_schema_object(variant.properties?.target)));
  const has_revision_target = (kind: "replace" | "close") => targets.some(target => get_schema_variant(target, "kind", kind)
    && has_schema_field(target, "record_ref") && has_schema_field(target, "expected_revision"));
  const feedback = quoted.some(variant => ["watch_ref", "expected_revision", "quote"]
    .every(field => has_schema_field(get_schema_object(variant.properties?.watch_feedback), field)));
  return { quote: quoted.length > 0, replace: has_revision_target("replace"), close: has_revision_target("close"), feedback };
}

// Apply checked, tool-specific copy to existing fields only. Unions retain their original validation and traversal paths.
export function describe_tool_schema(schema: Schema, fields: Readonly<Record<string, string>>, path = ""): Schema {
  const description = fields[path];
  const item = get_schema_object(schema.items);
  const describe_variant = (variant: Schema) => describe_tool_schema(variant, fields, path);
  return {
    ...schema,
    ...(description && { description }),
    ...(schema.properties && { properties: Object.fromEntries(Object.entries(schema.properties).map(([field, property]) => [
      field, typeof property === "object" ? describe_tool_schema(property, fields, path ? `${path}.${field}` : field) : property,
    ])) }),
    ...(item && { items: describe_tool_schema(item, fields, `${path}[]`) }),
    ...(Array.isArray(schema.items) && { items: schema.items.map(entry => typeof entry === "object"
      ? describe_tool_schema(entry, fields, `${path}[]`) : entry) }),
    ...(schema.oneOf && { oneOf: schema.oneOf.map(describe_variant) }),
    ...(schema.anyOf && { anyOf: schema.anyOf.map(describe_variant) }),
    ...(schema.allOf && { allOf: schema.allOf.map(describe_variant) }),
  };
}