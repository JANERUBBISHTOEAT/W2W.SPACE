import { useEffect, useState } from "react";
import { useEditorLines } from "~/utils/use-editor-lines";
import MonacoEditor from "~/components/MonacoEditor";

export default function TextEditor() {
  const { lineCount, onMount } = useEditorLines();
  const [hasMounted, setHasMounted] = useState(false);
  const [content, setContent] = useState("# Welcome to Text Editor\n\nStart typing...");
  useEffect(() => {
    setHasMounted(true);
    const suppressSave = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener("keydown", suppressSave, true);
    return () => document.removeEventListener("keydown", suppressSave, true);
  }, []);

  return (
    <div id="text-editor-container">
      <div id="text-editor-header">
        <h2>Text Editor</h2>
        <span>Temporary text · Cleared when you leave or reload</span>
      </div>
      <div id="text-editor-wrapper">
        {hasMounted ? (
          <MonacoEditor
            height="100%"
            defaultLanguage="markdown"
            value={content}
            theme="vs"
            onMount={onMount}
            onChange={(value) => setContent(value ?? "")}
            loading={<div className="editor-loading">Loading Editor...</div>}
            options={{
              fontSize: 14,
              minimap: { enabled: true },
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
