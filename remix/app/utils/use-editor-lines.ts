import { useCallback, useState } from "react";
import type { OnMount } from "@monaco-editor/react";

export function useEditorLines() {
  const [lineCount, setLineCount] = useState<number>();
  const onMount = useCallback<OnMount>((editor) => {
    const update = () => setLineCount(editor.getModel()?.getLineCount());
    update();
    editor.onDidChangeModelContent(update);
  }, []);
  return { lineCount, onMount };
}
