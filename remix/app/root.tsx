import { readBoundedForm } from "~/utils/request-body.server";
import "@fortawesome/fontawesome-free/css/all.min.css";
import {
  type LinksFunction,
  type ActionFunctionArgs,
  redirect,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useMatches,
  useNavigation,
} from "react-router";
import Notifications from "~/components/Notifications";
import TransferStatus from "~/components/TransferStatus";
import Sidebar from "~/components/Sidebar";
import appStyles from "~/styles/app.css?url";
import textEditorStyles from "~/styles/text-editor.css?url";
import sidebarStyles from "~/styles/sidebar.css?url";
import "sonner/dist/styles.css";
import { useEffect, useRef, useState } from "react";
import { canonicalHome, isPublicHome, privateRobots } from "../indexing.mjs";
import { listLocalFiles, refreshLocalFileShares, useLocalFiles } from "~/utils/files.local";
import type { PublicShare } from "~/utils/files.local";
import { setTextAvailability, useLocalTexts } from "~/utils/texts.local";
import { getTextTitle } from "~/utils/text-title";
import { PageNavigationProvider } from "~/utils/use-page-navigation";

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: appStyles },
  { rel: "stylesheet", href: textEditorStyles },
  { rel: "stylesheet", href: sidebarStyles },
];

export const action = async ({ request }: ActionFunctionArgs) => {
  const form = await readBoundedForm(request);
  if (form.get("type") === "text") {
    const { createEmptyText } = await import("~/utils/text.server");
    const text = await createEmptyText();
    return redirect(`/texts/${text.id}`);
  }
  return redirect("/new");
};

export default function App() {
  const files = useLocalFiles();
  const texts = useLocalTexts();
  const shareIds = [...new Set(files.flatMap((file) => file.shareId ? [file.shareId] : []))].sort().join(",");
  const checkedFiles = useRef(new Map<string, number>());
  useEffect(() => {
    const ids = shareIds.split(",").filter(id => /^[a-f0-9]{40}$/.test(id));
    const present = new Set(ids);
    for (const id of checkedFiles.current.keys()) if (!present.has(id)) checkedFiles.current.delete(id);
    const controller = new AbortController();
    let generation = 0;
    async function refresh() {
      if (controller.signal.aborted || !navigator.onLine) return;
      const now = Date.now();
      const pending = ids.filter(id => now - (checkedFiles.current.get(id) ?? 0) >= 30_000);
      if (!pending.length) return;
      const request = ++generation;
      const results = new Map<string, PublicShare | null>();
      const atRequest = new Map(listLocalFiles().map(file => [file.shareId ?? file.id, file]));
      for (let start = 0; start < pending.length; start += 40) {
        const batch = pending.slice(start, start + 40);
        try {
          const response = await fetch(`/api/files?ids=${batch.join(",")}`, { signal: controller.signal });
          if (!response.ok) continue;
          const { shares }: { shares: (PublicShare | null)[] } = await response.json();
          if (!Array.isArray(shares) || shares.length !== batch.length) continue;
          shares.forEach((share, i) => {
            if (share === null || share?.id === batch[i]) results.set(batch[i], share);
          });
        } catch { /* Network failures leave cached availability intact. */ }
        if (controller.signal.aborted || request !== generation) return;
      }
      if (!controller.signal.aborted && request === generation && results.size) {
        try { await refreshLocalFileShares(results, atRequest); }
        catch { return; }
        if (controller.signal.aborted || request !== generation) return;
        for (const id of results.keys()) checkedFiles.current.set(id, Date.now());
      }
    }
    void refresh();
    const retryOnline = () => { checkedFiles.current.clear(); void refresh(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", retryOnline);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", retryOnline);
    };
  }, [shareIds]);
  const textIds = texts.map(({ id }) => id).sort().join(",");
  useEffect(() => {
    if (!textIds) return;
    const ids = textIds.split(",");
    const controller = new AbortController();
    let lastCheck: number | null = null;
    async function check() {
      if (controller.signal.aborted || !navigator.onLine ||
          (lastCheck !== null && Date.now() - lastCheck < 30_000)) return;
      lastCheck = Date.now();
      for (let start = 0; start < ids.length && !controller.signal.aborted; start += 24) {
        const batch = ids.slice(start, start + 24);
        try {
          const response = await fetch("/api/texts/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: batch }),
            signal: controller.signal,
          });
          if (!response.ok || controller.signal.aborted) continue;
          const result: { missing?: unknown } = await response.json();
          if (controller.signal.aborted || !Array.isArray(result.missing)) continue;
          const missing = result.missing.filter((id): id is string => typeof id === "string" && batch.includes(id));
          await setTextAvailability(batch, missing);
        } catch { /* Network and storage errors never mark a share expired. */ }
      }
    }
    void check();
    const retryOnline = () => { lastCheck = null; void check(); };
    window.addEventListener("focus", check);
    window.addEventListener("online", retryOnline);
    return () => {
      controller.abort();
      window.removeEventListener("focus", check);
      window.removeEventListener("online", retryOnline);
    };
  }, [textIds]);
  const allItems = [
    ...files.map((file) => ({ kind: "file" as const, record: file })),
    ...texts.map((text) => ({ kind: "text" as const, record: text })),
  ].sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
  const { pathname, search } = useLocation();
  const publicHome = isPublicHome(pathname, search);
  // Preserve local tab titles after hydration without publishing a text
  // title (possibly its first line) in the initial document head.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => { setHydrated(true); }, []);
  const matches = useMatches();
  const currentText = matches.find(match => match.id === "routes/texts.$textId");
  const currentFile = matches.find(match => match.id === "routes/files.$fileId" || match.id === "routes/files.$fileId_.edit");
  const serverText = (currentText?.data as { text?: Parameters<typeof getTextTitle>[0] | null } | undefined)?.text;
  const textTitle = serverText ? getTextTitle(serverText) : texts.find(entry => entry.id === currentText?.params.textId)?.title;
  const fileId = currentFile?.params.fileId?.toLowerCase();
  const localFile = fileId ? files.find(entry => entry.id === fileId || entry.shareId === fileId) : undefined;
  const title = (textTitle ?? localFile?.displayName?.trim()) || "W2W";
  const navigation = useNavigation();
  const searching = typeof navigation.location?.state?.sidebarSearch === "string";

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="referrer" content="no-referrer" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>{hydrated ? title : "W2W"}</title>
        {publicHome ? (
          <link rel="canonical" href={canonicalHome} />
        ) : (
          <meta name="robots" content={privateRobots} />
        )}
        <Meta />
        <Links />
      </head>
      <body>
        <Notifications />
        <TransferStatus fileId={localFile?.shareId ?? fileId} />
        <Sidebar items={allItems} searching={Boolean(searching)} />
        <div
          className={
            navigation.state === "loading" && !searching ? "loading" : ""
          }
          id="detail"
          style={{ position: "relative" }}
        >
          <PageNavigationProvider><Outlet /></PageNavigationProvider>
        </div>

        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}
