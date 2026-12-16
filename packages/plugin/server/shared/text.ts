/** The first non-empty line of `text`, cut at a word boundary to `max` characters with an ellipsis; `more` says whether anything was left out. */
export function firstLine(text: string | undefined, max: number): { text: string; more: boolean } {
  const lines = (text ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  const line = lines[0] ?? '';
  const more = lines.length > 1;
  if (line.length <= max) return { text: line, more };
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return { text: `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`, more: true };
}

/** One sentence: the first line of a text, cut. */
export const oneSentence = (text: string | undefined, max = 200): string | undefined => firstLine(text, max).text || undefined;

/** `text`, or its first `max - 1` characters and an ellipsis when it is longer than `max`. */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
