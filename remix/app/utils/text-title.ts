export function getTextTitle(text: { title?: string; content: string }) {
  if (text.title !== undefined) return text.title;
  const firstContent = text.content.search(/\S/u);
  if (firstContent < 0) return "Untitled Text";
  const start = text.content.lastIndexOf("\n", firstContent) + 1;
  const end = text.content.indexOf("\n", firstContent);
  const line = text.content.slice(start, end < 0 ? undefined : end);
  return line.replace(/^#+\s*/, "").trim().slice(0, 80) || "Untitled Text";
}
