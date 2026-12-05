import { reactRouter } from "@react-router/dev/vite";
import { fileURLToPath } from "url";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";
import { config } from "dotenv";
import { closeRejectedUpload } from "./upload-response.mjs";
import { monacoAssetPath, monacoAssets } from "./monaco-assets.mjs";

config();
const isProduction = process.env.NODE_ENV === "production";

export default defineConfig({
  esbuild: isProduction
    ? {
        drop: ["console", "debugger"],
      }
    : {},
  plugins: [
    {
      name: "w2w-dev-middleware",
      configureServer(server) {
        server.middlewares.use(closeRejectedUpload);
        server.middlewares.use(monacoAssetPath, monacoAssets);
      },
    },
    reactRouter(),
    tsconfigPaths(),
  ],
  resolve: {
    alias: {
      "~": "/app",
      webtorrent: fileURLToPath(
        new URL(
          "./node_modules/webtorrent/dist/webtorrent.min.js",
          import.meta.url
        )
      ),
    },
  },
  ssr: {
    external: ["crypto", "webtorrent"],
  },
  optimizeDeps: {
    exclude: ["crypto", "webtorrent"],
  },
});
