export function getTextTitle(text: { title?: string; content: string }) {
  return text.title ?? (text.content.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").trim().slice(0, 80) || "Untitled Text");
}
