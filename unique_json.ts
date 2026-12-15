export function exactFields(
  row: unknown,
  fields: readonly string[],
): row is Record<string, unknown> {
  return !!row && typeof row === "object" && !Array.isArray(row) &&
    Object.keys(row).length === fields.length &&
    fields.every((key) => Object.hasOwn(row, key));
}

// Like JSON.parse, the result still needs the caller's domain checks.
export function parseUniqueJson(
  bytes: Uint8Array,
): ReturnType<typeof JSON.parse> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  // JSON.parse keeps the last value for a repeated name. In valid JSON
  // each colon outside strings introduces one object member. Compare the
  // count before and after parsing, including names with Unicode escapes.
  let members = 0;
  const value: unknown = JSON.parse(text, (_key, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      members += Object.keys(item).length;
    }
    return item;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
  }
  if (members !== 0) throw Error("Repeated JSON field");
  return value;
}
