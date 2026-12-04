import {
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
  data,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  useNavigate,
  useSubmit,
} from "react-router";
import { useEffect, useRef, useState, useCallback } from "react";
import MonacoEditor, { type OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { toast } from "sonner";
import { getTextByTextId, updateTextByTextId, accessText, cancelTextDraft } from "~/utils/text.server";
import { getTextTitle } from "~/utils/text-title";
import { ShareValidationError } from "~/utils/share.server";
import { isTextLanguage, textLanguages, type TextLanguage } from "~/utils/text-language";
import { forgetText, rememberText, type TextSummary } from "~/utils/texts.local";

export const loader = async ({ params }: LoaderFunctionArgs) => {
  const text = params.textId ? await getTextByTextId(params.textId) : null;
  if (!text) return redirect("/?message=Text+Not+Found");
  return data({ text }, { headers: { "Cache-Control": "no-store" } });
};

interface ActionData { success?: boolean; message?: string; text?: TextSummary }

export const action = async ({ params, request }: ActionFunctionArgs) => {
  if (!params.textId) return data({ success: false, message: "Text not found" }, { status: 404 });
  const form = await request.formData();
  const intent = form.get("intent");
  try {
    if (intent === "access") {
      const text = await accessText(params.textId);
      return Response.json({ success: !!text }, { status: text ? 200 : 404 });
    }
    if (intent === "cancel") {
      await cancelTextDraft(params.textId);
      return redirect("/");
    }
    if (intent === "save") {
      const content = form.get("content");
      if (typeof content !== "string") throw new ShareValidationError("Text content is required");
      const title = form.get("title");
      if (title !== null && typeof title !== "string") throw new ShareValidationError("Invalid text title");
      const language = form.get("language");
      if (language !== null && !isTextLanguage(language)) throw new ShareValidationError("Invalid text format");
      const text = await updateTextByTextId(params.textId, { content, title: title ?? undefined, language: language ?? undefined });
      return data(text
        ? { success: true, message: "Saved successfully", text: {
          id: text.id, token: text.token, lastAccessedAt: text.lastAccessedAt,
          title: getTextTitle(text),
        } }
        : { success: false, message: "This text share has expired" }, { status: text ? 200 : 404 });
    }
    return data({ success: false, message: "Unknown intent" }, { status: 400 });
  } catch (error) {
    if (error instanceof ShareValidationError) return data({ success: false, message: error.message }, { status: 400 });
    if (intent === "cancel") return data({ success: false, message: "Could not cancel this text. Please try again." }, { status: 503 });
    throw error;
  }
};

export default function TextEditor() {
  const submit = useSubmit();
  const navigation = useNavigation();
  const navigate = useNavigate();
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
  const { text } = useLoaderData<typeof loader>();
  const [content, setContent] = useState(
    text.content ?? "# Welcome\n\nStart typing...",
  );
  const [editedLanguage, setEditedLanguage] = useState<TextLanguage | null>(null);
  const language = editedLanguage ?? text.language ?? "markdown";
  const [editedTitle, setEditedTitle] = useState<string | null>(null);
  const title = editedTitle ?? getTextTitle(text);
  const currentTextIdRef = useRef(text.id);
  useEffect(() => {
    if (text.id !== currentTextIdRef.current) {
      setContent(text.content);
      setEditedTitle(null);
      setEditedLanguage(null);
      currentTextIdRef.current = text.id;
    }
  }, [text]);
  useEffect(() => {
    // Loaders can run for revalidation and prefetch. Only a mounted document
    // counts as a reader; background loader requests never extend its TTL.
    const controller = new AbortController();
    void fetch(`/texts/${text.id}.data`, {
      method: "POST",
      body: new URLSearchParams({ intent: "access" }),
      signal: controller.signal,
    }).then((response) => {
      if (!response.ok) toast.error("This text share has expired");
    }).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("Could not refresh this text share");
    });
    return () => controller.abort();
  }, [text.id]);
  const [isSaving, setIsSaving] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const actionData = useActionData<ActionData>();
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const busy = isSaving || isCancelling || navigation.state !== "idle";

  const handleSave = useCallback(() => {
    if (busy) return;
    setIsSaving(true);
    const formData = new FormData();
    formData.append("intent", "save");
    formData.append("content", editorRef.current?.getValue() ?? content);
    if (editedTitle !== null) formData.append("title", editedTitle);
    if (editedLanguage !== null) formData.append("language", editedLanguage);
    submit(formData, { method: "post", action: `/texts/${text.id}` });
  }, [busy, content, editedTitle, editedLanguage, submit, text.id]);

  const shownActionDataRef = useRef<typeof actionData>(undefined);
  useEffect(() => {
    if (!actionData) return;
    if (shownActionDataRef.current === actionData) return;
    shownActionDataRef.current = actionData;
    setIsSaving(false);
    setIsCancelling(false);
    if (actionData.success) {
      if (actionData.text) {
        setEditedTitle(null);
        setEditedLanguage(null);
        try { rememberText(actionData.text); }
        catch { /* The history store displays a storage error; the server save succeeded. */ }
      }
      const msg = actionData.message || "Saved successfully";
      const token = actionData.text?.token;
      toast.success(msg, {
        ...(token
          ? {
              action: {
                label: "Copy token",
                onClick: () => {
                  navigator.clipboard.writeText(token).then(
                    () => toast.success("Copied!"),
                    () => toast.error("Failed to copy"),
                  );
                },
              },
            }
          : {}),
      });
    } else if (actionData.message) {
      toast.error(actionData.message);
    }
  }, [actionData]);

  const handleEditorDidMount: OnMount = (editor) => {
    editorRef.current = editor;
  };

  const handleEditorChange = (value: string | undefined) => {
    if (value !== undefined) {
      setContent(value);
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

  const handleDelete = () => {
    if (busy) return;
    if (!text.draft) {
      try { forgetText(text.id); }
      catch { return; }
      toast.success("Removed from your list. The share link still works.");
      navigate("/");
      return;
    }
    setIsCancelling(true);
    submit({ intent: "cancel" }, { method: "post", action: `/texts/${text.id}` });
  };

  const copyToken = async () => {
    if (text?.token) {
      await navigator.clipboard.writeText(text.token);
      toast.success("Token copied to clipboard");
    }
  };

  return (
    <div id="text-editor-container">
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
              onChange={(event) => setEditedTitle(event.target.value)}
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
            <button id="copy-token" type="button" onClick={copyToken}>
              Copy
            </button>
          </p>
        </div>
        <div id="text-editor-header-right">
          <select
            value={language}
            onChange={(e) => { if (isTextLanguage(e.target.value)) setEditedLanguage(e.target.value); }}
            disabled={busy}
            title="Select programming language"
            aria-label="Select programming language"
          >
            {textLanguages.map((lang) => (
              <option key={lang.value} value={lang.value}>
                {lang.label}
              </option>
            ))}
          </select>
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
            onChange={handleEditorChange}
            onMount={handleEditorDidMount}
            loading={<div className="editor-loading">Loading Editor...</div>}
            options={{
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
        Total Characters: {content.length} | Lines: {content.split("\n").length}
      </div>
    </div>
  );
}
