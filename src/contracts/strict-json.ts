type JsonReviver = (key: string, value: unknown, context?: { source: string }) => unknown;

export function parse_json_with_unique_keys(text: string, reviver?: JsonReviver): unknown {
  const value: unknown = JSON.parse(text, reviver);
  check_json_keys(text);
  return value;
}

export function check_json_keys(text: string, forbidden?: string) {
  const object_keys: (Set<string> | null)[] = [];
  const tokens = /["{}\[\]]/g;
  const string_end = /["\\]/g;
  const colon = /\s*:/y;

  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    switch (token[0]) {
      case "{":
        object_keys.push(new Set());
        break;
      case "[":
        object_keys.push(null);
        break;
      case "}":
      case "]":
        object_keys.pop();
        break;
      case '"': {
        string_end.lastIndex = tokens.lastIndex;
        while (string_end.exec(text)?.[0] === "\\") string_end.lastIndex++;
        tokens.lastIndex = string_end.lastIndex;

        const keys = object_keys.at(-1);
        colon.lastIndex = tokens.lastIndex;
        if (keys && colon.test(text)) {
          const key: string = JSON.parse(text.slice(token.index, tokens.lastIndex));
          if (key === forbidden) throw new SyntaxError("Forbidden JSON key");
          if (keys.has(key)) throw new SyntaxError("Duplicate JSON object key");
          keys.add(key);
        }
        break;
      }
    }
  }
}
