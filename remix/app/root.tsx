import { readBoundedForm } from "~/utils/request-body.server";
import "@fortawesome/fontawesome-free/css/all.min.css";
import {
  type LinksFunction,
  type LoaderFunctionArgs,
  type ActionFunctionArgs,
  data,
  redirect,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLoaderData,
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
import { useEffect } from "react";
import { getLocalFile, putLocalFile, useLocalFiles } from "~/utils/files.local";
import type { PublicShare } from "~/utils/files.local";
import { setTextAvailability, useLocalTexts } from "~/utils/texts.local";
import { getTextTitle } from "~/utils/text-title";

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: appStyles },
  { rel: "stylesheet", href: textEditorStyles },
  { rel: "stylesheet", href: sidebarStyles },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const q = new URL(request.url).searchParams.get("q");
  return data({ q });
};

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
  const { q } = useLoaderData<typeof loader>();
  const files = useLocalFiles();
  const texts = useLocalTexts();
  const shareIds = [...new Set(files.flatMap((file) => file.shareId ? [file.shareId] : []))].sort().join(",");
  useEffect(() => {
    let cancelled = false;
    for (const shareId of shareIds.split(",").filter(Boolean)) {
      void fetch(`/api/files?shareId=${encodeURIComponent(shareId)}`)
        .then(async (response) => {
          const result: { share?: PublicShare | null } = await response.json();
          if (cancelled) return;
          const file = getLocalFile(shareId);
          if (!file) return;
          if (response.ok && result.share) putLocalFile({ ...file, share: result.share, status: undefined });
          else if (response.status === 404 || response.status === 410) putLocalFile({ ...file, status: "expired" });
        }).catch(() => {});
    }
    return () => { cancelled = true; };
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
          setTextAvailability(batch, missing);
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
  const query = q?.toLowerCase();
  const allItems = [
    ...files.filter((file) => !query || `${file.displayName} ${file.notes} ${file.share?.token || ""}`.toLowerCase().includes(query))
      .map((file) => ({ kind: "file" as const, record: file })),
    ...texts.filter((text) => !query || `${text.title} ${text.token}`.toLowerCase().includes(query))
      .map((text) => ({ kind: "text" as const, record: text })),
  ].sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
  const matches = useMatches();
  const currentText = matches.find(match => match.id === "routes/texts.$textId");
  const currentFile = matches.find(match => match.id === "routes/files.$fileId" || match.id === "routes/files.$fileId_.edit");
  const serverText = (currentText?.data as { text?: Parameters<typeof getTextTitle>[0] | null } | undefined)?.text;
  const textTitle = serverText ? getTextTitle(serverText) : texts.find(entry => entry.id === currentText?.params.textId)?.title;
  const fileId = currentFile?.params.fileId?.toLowerCase();
  const localFile = fileId ? files.find(entry => entry.id === fileId || entry.shareId === fileId) : undefined;
  const title = (textTitle ?? localFile?.displayName?.trim()) || "W2W";
  const navigation = useNavigation();
  const searching =
    navigation.location &&
    new URLSearchParams(navigation.location.search).has("q");

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>{title}</title>
        <Meta />
        <Links />
      </head>
      <body>
        <Notifications />
        <TransferStatus />
        <Sidebar items={allItems} q={q} searching={Boolean(searching)} />
        <div
          className={
            navigation.state === "loading" && !searching ? "loading" : ""
          }
          id="detail"
          style={{ position: "relative" }}
        >
          <Outlet />
        </div>

        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}
