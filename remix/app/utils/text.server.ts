import { createTextShare, editTextShare } from "./share.server";
import type { TextLanguage } from "./text-language";
export { getTextShare as getTextByTextId, touchTextShare as accessText, cancelTextDraft } from "./share.server";
export function createEmptyText() { return createTextShare(undefined, { draft: true }); }
export function updateTextByTextId(id: string, updates: { content?: string; expectedContentVersion?: string; title?: string; language?: TextLanguage }) {
  return editTextShare(id, updates.content, updates.title, updates.language, updates.expectedContentVersion);
}
