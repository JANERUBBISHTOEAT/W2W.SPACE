import { useEffect, useState } from "react";
import { toast } from "sonner";
import { withHistoryLock } from "./history-lock";

export interface TextSummary {
  id: string;
  revision?: number;
  token: string;
  title: string;
  lastAccessedAt: string;
}

export interface LocalText extends TextSummary {
  createdAt: string;
  status?: "expired";
}

export const LOCAL_TEXTS_KEY = "w2w.texts.v1";
const changeEvent = "w2w:texts-changed";

function summary(text: TextSummary): TextSummary {
  // Text content and any server-only fields never enter browser history.
  return { id: text.id, token: text.token, title: text.title, lastAccessedAt: text.lastAccessedAt,
    ...(typeof text.revision === "number" && Number.isSafeInteger(text.revision) && text.revision >= 0 ? { revision: text.revision } : {}) };
}

export function listLocalTexts(): LocalText[] {
  if (typeof window === "undefined") return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LOCAL_TEXTS_KEY) || "[]");
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    return value.flatMap((text: unknown) => {
      if (!text || typeof text !== "object") return [];
      const record = text as Partial<LocalText>;
      if (typeof record.id !== "string" || !/^[a-f\d-]{36}$/i.test(record.id)
        || typeof record.token !== "string" || !/^\d{1,6}$/.test(record.token)
        || typeof record.title !== "string" || typeof record.lastAccessedAt !== "string"
        || typeof record.createdAt !== "string" || seen.has(record.id)) return [];
      seen.add(record.id);
      return [{ ...summary(record as LocalText), createdAt: record.createdAt,
        ...(record.status === "expired" ? { status: "expired" as const } : {}) }];
    });
  } catch {
    return [];
  }
}

export function getLocalText(id: string) {
  return listLocalTexts().find((text) => text.id === id);
}

function rememberTextNow(text: TextSummary, replaceId?: string): LocalText {
  const texts = listLocalTexts().filter(item => item.id !== replaceId);
  const index = texts.findIndex((entry) => entry.id === text.id);
  if (index >= 0 && (texts[index].revision ?? -1) > (text.revision ?? -1)) return texts[index];
  const record: LocalText = {
    ...summary(text),
    createdAt: index >= 0 ? texts[index].createdAt : new Date().toISOString(),
  };
  if (index < 0) texts.unshift(record);
  else texts[index] = record;
  try {
    localStorage.setItem(LOCAL_TEXTS_KEY, JSON.stringify(texts));
  } catch {
    const message = "This browser could not save your text history. Check its storage settings or free some space.";
    toast.error(message);
    throw new Error(message);
  }
  window.dispatchEvent(new Event(changeEvent));
  return record;
}

function forgetTextNow(id: string): void {
  const texts = listLocalTexts();
  const remaining = texts.filter((text) => text.id !== id);
  if (remaining.length === texts.length) return;
  try { localStorage.setItem(LOCAL_TEXTS_KEY, JSON.stringify(remaining)); }
  catch {
    const message = "This browser could not remove the text from your list.";
    toast.error(message);
    throw new Error(message);
  }
  window.dispatchEvent(new Event(changeEvent));
}

// Backup transactions take LOCAL_TEXTS_KEY before touching the list. A restore
// replaces the old row and inserts its successor in a single localStorage write.
export const textHistoryWriter = { remember: rememberTextNow, forget: forgetTextNow };

export function rememberText(text: TextSummary) {
  return withHistoryLock(LOCAL_TEXTS_KEY, () => rememberTextNow(text));
}

export function setTextAvailability(checked: readonly string[], missing: readonly string[]) {
  return withHistoryLock(LOCAL_TEXTS_KEY, () => setTextAvailabilityNow(checked, missing));
}

function setTextAvailabilityNow(checked: readonly string[], missing: readonly string[]) {
  const checkedIds = new Set(checked);
  const missingIds = new Set(missing);
  let changed = false;
  const texts = listLocalTexts().map((text) => {
    if (!checkedIds.has(text.id)) return text;
    const status = missingIds.has(text.id) ? "expired" as const : undefined;
    if (text.status === status) return text;
    changed = true;
    return { ...text, status };
  });
  if (!changed) return;
  localStorage.setItem(LOCAL_TEXTS_KEY, JSON.stringify(texts));
  window.dispatchEvent(new Event(changeEvent));
}

export function useLocalTexts() {
  const [texts, setTexts] = useState<LocalText[]>([]);
  useEffect(() => {
    const refresh = () => setTexts(listLocalTexts());
    refresh();
    window.addEventListener(changeEvent, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(changeEvent, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);
  return texts;
}
