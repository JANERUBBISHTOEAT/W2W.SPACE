import {
  type ActionFunctionArgs,
  type ClientActionFunctionArgs,
  type ClientLoaderFunctionArgs,
  type LoaderFunctionArgs,
  data,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  useNavigate,
  useRevalidator,
  useSubmit,
} from "react-router";
import { useEffect, useRef, useState, useCallback, useMemo, type MutableRefObject } from "react";
import * as FormatSelect from "@radix-ui/react-select";
import MonacoEditor from "~/components/MonacoEditor";
import { toast } from "sonner";
import DeletedShare from "~/components/DeletedShare";
import { getTextByTextId, updateTextByTextId, accessText, cancelTextDraft } from "~/utils/text.server";
import { copyVerifiedToken } from "~/utils/copy-token";
import { useEditorLines } from "~/utils/use-editor-lines";
import { useRestoredShare } from "~/utils/use-restored-share";
import { usePageNavigation } from "~/utils/use-page-navigation";
import { getTextTitle } from "~/utils/text-title";
import { readTextSaveForm } from "~/utils/request-body.server";
import { ShareConflictError, ShareValidationError } from "~/utils/share.server";
import { isTextLanguage, textLanguages, type TextLanguage } from "~/utils/text-language";
import { deleteTextBackup, getBackup, moveRestoredTextBackup, saveTextBackup, useBackupAvailability, type TextBackup } from "~/utils/share-backups";
import { rememberText, setTextAvailability, useLocalTexts, type TextSummary } from "~/utils/texts.local";

export const loader = async ({ params }: LoaderFunctionArgs) => {
  const textId = params.textId || "";
  const text = textId ? await getTextByTextId(textId) : null;
  return data({ text, textId }, { status: text ? 200 : 410, headers: { "Cache-Control": "no-store" } });
};

// Keep a network error in the mounted editor. Letting the router swap in an
// error boundary would discard changes before the user can retry or copy them.
export async function clientAction({ request, serverAction }: ClientActionFunctionArgs) {
  try { return await serverAction<typeof action>(); }
  catch (error) {
    if (request.signal.aborted || error instanceof Response) throw error;
    return data({ success: false, message: "Could not reach the server. Your edits are still here. Reconnect and try again." }, { status: 503 });
  }
}

type LoadedText = NonNullable<Awaited<ReturnType<typeof getTextByTextId>>>;
let mountedText: LoadedText | undefined;

export async function clientLoader({ params, request, serverLoader }: ClientLoaderFunctionArgs) {
  try { return { ...await serverLoader<typeof loader>(), refreshFailed: false }; }
  catch (error) {
    // A successful save may be followed by a failed revalidation. The cached
    // snapshot is scoped to this mounted tab and never serves a different ID.
    if (request.signal.aborted || !mountedText || mountedText.id !== params.textId) throw error;
    return { text: mountedText, textId: mountedText.id, refreshFailed: true };
  }
}

interface ActionData { success?: boolean; expired?: boolean; conflict?: boolean; message?: string; text?: TextSummary }

export const action = async ({ params, request }: ActionFunctionArgs) => {
  if (!params.textId) return data({ success: false, message: "Text not found" }, { status: 404 });
  let intent: FormDataEntryValue | null = null;
  try {
    const form = await readTextSaveForm(request);
    intent = form.get("intent");
    if (intent === "access") {
      const found = await accessText(params.textId);
      return Response.json({ success: found }, { status: found ? 200 : 404 });
    }
    if (intent === "cancel") {
      await cancelTextDraft(params.textId);
      return redirect("/");
    }
    if (intent === "save") {
      const content = form.get("content");
      if (content !== null && typeof content !== "string") throw new ShareValidationError("Invalid text content");
      const expectedVersion = form.get("expectedContentVersion");
      if (expectedVersion !== null && (typeof expectedVersion !== "string" || !expectedVersion || expectedVersion.length > 64)) {
        throw new ShareValidationError("Invalid text version");
      }
      const title = form.get("title");
      if (title !== null && typeof title !== "string") throw new ShareValidationError("Invalid text title");
      const language = form.get("language");
      if (language !== null && !isTextLanguage(language)) throw new ShareValidationError("Invalid text format");
      if (content === null && title === null && language === null && expectedVersion === null) {
        throw new ShareValidationError("Missing text changes");
      }
      const text = await updateTextByTextId(params.textId, {
        content: content ?? undefined, title: title ?? undefined, language: language ?? undefined,
        expectedContentVersion: expectedVersion ?? undefined,
      });
      return data(text
        ? { success: true, message: "Saved successfully", text: {
          id: text.id, token: text.token, lastAccessedAt: text.lastAccessedAt,
          title: getTextTitle(text), revision: text.revision ?? 0,
        } }
        : { success: false, expired: true, message: "This text share has expired" }, { status: text ? 200 : 404 });
    }
    return data({ success: false, message: "Unknown intent" }, { status: 400 });
  } catch (error) {
    if (error instanceof Response) return data({ success: false, message: await error.text() }, { status: error.status });
    if (error instanceof ShareConflictError) return data({ success: false, conflict: true }, { status: 409 });
    if (error instanceof ShareValidationError) return data({ success: false, message: error.message }, { status: 400 });
    if (intent === "cancel") return data({ success: false, message: "Could not cancel this text. Please try again." }, { status: 503 });
    if (intent === "save") return data({ success: false, message: "Could not confirm the save. Your edits are still here." }, { status: 503 });
    throw error;
  }
};

export default function TextRoute() {
  const { text, textId, refreshFailed } = useLoaderData<typeof clientLoader>();
  useEffect(() => {
    mountedText = text ?? undefined;
    return () => { mountedText = undefined; };
  }, [text]);
  return <TextSession key={textId} textId={textId} text={text} refreshFailed={refreshFailed} />;
}

function TextSession({ text, textId, refreshFailed }: { text: LoadedText | null; textId: string; refreshFailed: boolean }) {
  // This buffer survives editor unmount on expiry, but never leaves the tab.
  const pending = useRef<TextBackup | null>(null);
  return text ? <TextEditor text={text} pending={pending} refreshFailed={refreshFailed} /> : <>
    {pending.current && <RecoverEdits copy={pending.current} />}
    <ExpiredText textId={textId} />
  </>;
}

async function publishCopy(copy: TextBackup): Promise<TextSummary> {
  const response = await fetch("/api/new/text", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ intent: "restore", content: copy.content, title: copy.title, language: copy.language }), signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("Could not republish this text. Your copy was kept.");
  return response.json();
}

function RecoverEdits({ copy }: { copy: TextBackup }) {
  const beginRestore = useRestoredShare();
  const [publishing, setPublishing] = useState(false);
  async function publish() {
    const showRestored = beginRestore();
    setPublishing(true);
    try {
      const restored = await publishCopy(copy);
      // Store the newly published body before exposing its history entry.
      // A later removal must never be followed by a pending backup write.
      let stored = true;
      try { await saveTextBackup(restored.id, { ...copy, title: copy.title?.trim() || undefined }, restored.revision ?? 0); }
      catch { stored = false; }
      try { await rememberText(restored); }
      catch { stored = false; }
      const path = `/texts/${restored.id}`;
      if (stored) showRestored(path, "Your edits were published with a new share link.");
      else showRestored(path, "Your edits were published. This browser could not finish saving your local copy.", "warning");
    } catch {
      toast.error("Could not publish your edits. You can still copy them here.");
    } finally { setPublishing(false); }
  }
  return <section className="expired-edit-recovery" aria-label="Unsaved edits">
    <h2>Your unsaved edits</h2>
    <p>This share expired. Copy your text or save it with a new link before leaving this page.</p>
    <textarea aria-label="Unsaved text" rows={6} readOnly value={copy.content} />
    <button type="button" disabled={publishing} onClick={() => void publish()}>Save as new share</button>
  </section>;
}

function ExpiredText({ textId }: { textId: string }) {
  const navigate = useNavigate();
  const beginRestore = useRestoredShare();
  const capturePage = usePageNavigation();
  const saved = useLocalTexts().find(({ id }) => id === textId);
  const availability = useBackupAvailability("text", textId);
  const hasLocalCopyOrHistory = !!saved || availability === "available";
  useEffect(() => {
    if (textId) void setTextAvailability([textId], [textId]).catch(() => {});
  }, [textId]);
  return <DeletedShare
    itemName={saved?.title}
    key={textId}
    availability={availability}
    onRemove={hasLocalCopyOrHistory ? async () => {
      const isCurrentPage = capturePage();
      await deleteTextBackup(textId, "permanent");
      if (isCurrentPage()) navigate("/");
      toast.success("Removed from your list and this browser.");
    } : undefined}
    onRestore={hasLocalCopyOrHistory ? async () => {
      const showRestored = beginRestore();
      const copy = await getBackup("text", textId);
      if (!copy) throw new Error("No local copy in this browser.");
      const restored = await publishCopy(copy);
      const path = `/texts/${restored.id}`;
      try {
        const outcome = await moveRestoredTextBackup(textId, restored, copy);
        if (outcome !== "moved") {
          const message = outcome === "updated"
            ? "A newer local copy was kept. Restore again to share the latest version."
            : "The new share was published. Your local copy was removed while restoring.";
          toast.info(message, {
            action: { label: "Open new share", onClick: () => navigate(path) },
          });
          return;
        }
      } catch {
        showRestored(path, "Text restored. Browser storage could not finish updating your local copies.", "warning");
        return;
      }
      showRestored(path, "Text restored with a new share link.");
    } : undefined}
  />;
}

async function copyTextToken({ id, token }: Pick<TextSummary, "id" | "token">, successMessage: string) {
  try {
    await copyVerifiedToken(async () => {
      const response = await fetch("/api/new/token", {
        method: "POST",
        body: new URLSearchParams({ intent: "verifyTextToken", textId: id, token }),
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
      });
      if (response.status !== 204) throw new Error("This token no longer identifies this text.");
      return token;
    });
    toast.success(successMessage);
  } catch {
    toast.error("Could not verify and copy the token. Check your connection and clipboard access, then reopen the share.");
  }
}

function TextEditor({ text, pending, refreshFailed }: { text: LoadedText; pending: MutableRefObject<TextBackup | null>; refreshFailed: boolean }) {
  const capturePage = usePageNavigation();
  const submit = useSubmit();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const { revalidate } = useRevalidator();
  const [hasMounted, setHasMounted] = useState(false);
  const [compactEditor, setCompactEditor] = useState(false);
  useEffect(() => {
    const compact = window.matchMedia("(max-width: 767px), (max-width: 1023px) and (max-height: 500px) and (pointer: coarse)");
    const update = () => setCompactEditor(compact.matches);
    update();
    setHasMounted(true);
    compact.addEventListener("change", update);
    return () => compact.removeEventListener("change", update);
  }, []);
  const [bodyEdit, setBodyEdit] = useState<{ value: string; original: string; version: string } | null>(null);
  const content = bodyEdit?.value ?? text.content;
  const [conflict, setConflict] = useState(false);
  const [editedLanguage, setEditedLanguage] = useState<TextLanguage | null>(null);
  const language = editedLanguage ?? text.language ?? "markdown";
  const [editedTitle, setEditedTitle] = useState<string | null>(null);
  const savedTitle = useMemo(() => getTextTitle(text), [text]);
  const title = editedTitle ?? savedTitle;
  const { lineCount, onMount } = useEditorLines();
  useEffect(() => {
    pending.current = bodyEdit || editedTitle !== null || editedLanguage !== null
      ? { content, title: editedTitle ?? text.title, language: editedLanguage ?? text.language }
      : null;
  }, [pending, bodyEdit, content, text.title, text.language, editedTitle, editedLanguage]);
  useEffect(() => {
    if (text.draft) return;
    const summary = { id: text.id, title: savedTitle, revision: text.revision ?? 0, token: text.token, lastAccessedAt: text.lastAccessedAt };
    void saveTextBackup(text.id, { content: text.content, title: text.title, language: text.language }, summary.revision, summary)
      .catch(() => {
        void rememberText(summary).catch(() => {});
        toast.error("Could not back up this text in this browser.");
      });
  }, [text, savedTitle]);
  useEffect(() => {
    // Loaders can run for revalidation and prefetch. Only a mounted document
    // counts as a reader; background loader requests never extend its TTL.
    const controller = new AbortController();
    void fetch(`/texts/${text.id}.data`, {
      method: "POST",
      body: new URLSearchParams({ intent: "access" }),
      signal: controller.signal,
    }).then(async (response) => {
      // Consume the small Single Fetch response. With no-store, leaving its
      // body unread can keep the browser's access request open indefinitely.
      await response.arrayBuffer();
      if (response.status === 404 || response.status === 410) void revalidate();
      else if (!response.ok) toast.error("Could not refresh this text share");
    }).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("Could not refresh this text share");
    });
    return () => controller.abort();
  }, [text.id, revalidate]);
  const [isSaving, setIsSaving] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const actionData = useActionData<ActionData>();
  const busy = isSaving || isCancelling || navigation.state !== "idle";

  const handleSave = useCallback(() => {
    if (busy) return;
    setIsSaving(true);
    const formData = new FormData();
    formData.append("intent", "save");
    formData.append("expectedContentVersion", bodyEdit?.version ?? text.contentVersion ?? "0");
    if (bodyEdit) formData.append("content", bodyEdit.value);
    if (editedTitle !== null) formData.append("title", editedTitle);
    if (editedLanguage !== null) formData.append("language", editedLanguage);
    submit(formData, { method: "post", action: `/texts/${text.id}` });
  }, [busy, bodyEdit, editedTitle, editedLanguage, submit, text.id, text.contentVersion]);

  const waitingForRefresh = useRef<TextSummary>();
  useEffect(() => {
    const saved = waitingForRefresh.current;
    if (!saved || refreshFailed) return;
    waitingForRefresh.current = undefined;
    if (saved.revision !== text.revision) return;
    setBodyEdit(edit => !edit || edit.value === text.content ? null
      : { ...edit, original: text.content, version: text.contentVersion ?? "0" });
    setEditedTitle(value => value === saved.title ? null : value);
    setEditedLanguage(value => value === text.language ? null : value);
  }, [refreshFailed, text]);

  const shownActionDataRef = useRef<typeof actionData>(undefined);
  const lastSavedToastId = useRef<string | number>();
  useEffect(() => {
    if (!actionData || navigation.state !== "idle") return;
    if (shownActionDataRef.current === actionData) return;
    shownActionDataRef.current = actionData;
    setIsSaving(false);
    setIsCancelling(false);
    if (actionData.success) {
      if (refreshFailed) {
        waitingForRefresh.current = actionData.text;
        toast.warning("Saved, but the latest version could not load. Your edits are still here.");
        return;
      }
      if (actionData.text) {
        setBodyEdit(null);
        setConflict(false);
        setEditedTitle(null);
        setEditedLanguage(null);
      }
      const msg = actionData.message || "Saved successfully";
      const saved = actionData.text;
      if (lastSavedToastId.current !== undefined) toast.dismiss(lastSavedToastId.current);
      lastSavedToastId.current = toast.success(msg, {
        ...(saved
          ? {
              action: {
                label: "Copy token",
                onClick: () => { void copyTextToken(saved, "Copied!"); },
              },
            }
          : {}),
      });
    } else if (actionData.conflict) {
      setConflict(true);
      void revalidate();
    } else if (actionData.expired) {
      void revalidate();
    } else if (actionData.message) {
      toast.error(actionData.message);
    }
  }, [actionData, refreshFailed, revalidate, navigation.state]);

  const handleEditorChange = (value: string | undefined) => {
    if (value !== undefined) {
      setBodyEdit((edit) => {
        const original = edit?.original ?? text.content;
        return value === original ? null : { value, original, version: edit?.version ?? text.contentVersion ?? "0" };
      });
    }
  };

  // Handle keyboard shortcuts globally to prevent browser save dialog
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        // Let the filename input and editor use the same save shortcut.
        const target = e.target;
        const isTokenInput =
          target instanceof HTMLElement &&
          target.getAttribute("aria-label") === "Token";

        if (!isTokenInput) {
          e.preventDefault();
          e.stopPropagation();
          handleSave();
          return false;
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handleSave]);

  const handleDelete = async () => {
    if (busy) return;
    if (!text.draft) {
      const isCurrentPage = capturePage();
      try { await deleteTextBackup(text.id, "from-list"); }
      catch { toast.error("Could not remove this browser’s copy."); return; }
      toast.success("Removed from your list. The share link still works.");
      if (isCurrentPage()) navigate("/");
      return;
    }
    setIsCancelling(true);
    submit({ intent: "cancel" }, { method: "post", action: `/texts/${text.id}` });
  };

  return (
    <div id="text-editor-container">
      {refreshFailed && <section role="alert" aria-label="Refresh failed">
        <p>Could not refresh this share. Your edits are still here.</p>
        <button type="button" disabled={busy} onClick={() => void revalidate()}>Retry loading</button>
      </section>}
      {conflict && <section role="alert" aria-label="Text save conflict">
        <p>Someone else saved a newer version. Copy your edits before loading their text.</p>
        <button type="button" disabled={busy} onClick={() => {
          setBodyEdit(null);
          setConflict(false);
          void revalidate();
        }}>Load latest body</button>
      </section>}
      <div id="text-editor-header">
        <div id="text-editor-header-left">
          <i
            className="fas fa-file-code fa-2x"
            style={{ color: "#818181" }}
          ></i>
          <p>
            <input
              type="text"
              value={title}
              onChange={(event) => setEditedTitle(event.target.value === savedTitle ? null : event.target.value)}
              disabled={busy}
              maxLength={80}
              aria-label="Text filename"
              placeholder="Untitled Text"
            />
            <input
              aria-label="Token"
              name="token"
              value={text?.token || ""}
              placeholder="Token"
              type="text"
              disabled
              readOnly
            />
            <button id="copy-token" type="button" onClick={() => void copyTextToken(text, "Token copied to clipboard")}>
              Copy
            </button>
          </p>
        </div>
        <div id="text-editor-header-right">
          <FormatSelect.Root value={language} disabled={busy} onValueChange={(value) => {
            if (isTextLanguage(value)) setEditedLanguage(value === (text.language ?? "markdown") ? null : value);
          }}>
            <FormatSelect.Trigger className="text-format-trigger" aria-label="Select programming language">
              <FormatSelect.Value />
              <FormatSelect.Icon asChild><i className="fas fa-chevron-down" aria-hidden="true" /></FormatSelect.Icon>
            </FormatSelect.Trigger>
            <FormatSelect.Portal>
              <FormatSelect.Content className="text-format-menu" position="popper" align="end" sideOffset={8} collisionPadding={12}>
                <FormatSelect.ScrollUpButton className="text-format-scroll" aria-hidden="true">↑</FormatSelect.ScrollUpButton>
                <FormatSelect.Viewport className="text-format-options">
                  {textLanguages.map((lang) => <FormatSelect.Item className="text-format-option" key={lang.value} value={lang.value}>
                    <FormatSelect.ItemText>{lang.label}</FormatSelect.ItemText>
                    <FormatSelect.ItemIndicator className="text-format-check" aria-hidden="true">✓</FormatSelect.ItemIndicator>
                  </FormatSelect.Item>)}
                </FormatSelect.Viewport>
                <FormatSelect.ScrollDownButton className="text-format-scroll" aria-hidden="true">↓</FormatSelect.ScrollDownButton>
              </FormatSelect.Content>
            </FormatSelect.Portal>
          </FormatSelect.Root>
          <button
            className="text-save-button"
            onClick={handleSave}
            disabled={busy}
          >
            {isSaving
              ? "Saving..."
              : "Save"}
          </button>
          <button className="text-close-button" onClick={handleDelete} disabled={busy} title={text.draft ? "Discard this unsaved draft" : "Remove from your list only. The share link stays active."} style={{ position: "relative", color: "#f44250", cursor: busy ? "wait" : "pointer", opacity: 1 }}>
            <span aria-hidden style={{ visibility: "hidden" }}>Delete</span>
            <span style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>{text.draft ? "Cancel" : "Delete"}</span>
          </button>
        </div>
      </div>

      <div id="text-editor-wrapper">
        {hasMounted ? (
          <MonacoEditor
            height="100%"
            language={language}
            value={content}
            theme="vs"
            onMount={onMount}
            onChange={handleEditorChange}
            loading={<div className="editor-loading">Loading Editor...</div>}
            options={{
              readOnly: busy,
              fontSize: compactEditor ? 16 : 14,
              minimap: { enabled: !compactEditor },
              wordWrap: compactEditor ? "on" : "off",
              lineNumbersMinChars: compactEditor ? 3 : 5,
              scrollBeyondLastLine: false,
              automaticLayout: true,
              tabSize: 2,
              tabCompletion: "on",
              multiCursorModifier: "ctrlCmd",
              formatOnPaste: true,
              formatOnType: true,
              quickSuggestions: true,
              suggestOnTriggerCharacters: true,
              acceptSuggestionOnCommitCharacter: true,
              acceptSuggestionOnEnter: "on",
              lineNumbers: "on",
            }}
          />
        ) : null}
      </div>

      <div id="text-editor-footer">
        Total Characters: {content.length} | Lines: {lineCount ?? "…"}
      </div>
    </div>
  );
}
