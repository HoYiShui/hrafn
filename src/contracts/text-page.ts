export const text_page_size = 8000;

export function build_text_page(text: string, start: number) {
  let end = Math.min(start + text_page_size, text.length);
  const last_unit = text.charCodeAt(end - 1);
  if (end < text.length && last_unit >= 0xd800 && last_unit <= 0xdbff) end--;
  return { text: text.slice(start, end), unit: "utf16_code_units" as const, start, end, total: text.length };
}
