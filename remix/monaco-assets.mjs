import { fileURLToPath } from "node:url";
import express from "express";

export const monacoAssetPath = "/monaco/vs";
export const monacoAssets = express.static(
  fileURLToPath(new URL("./node_modules/monaco-editor/min/vs/", import.meta.url)),
  { maxAge: "1h" },
);
