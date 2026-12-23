import { readBoundedForm } from "~/utils/request-body.server";
import * as Tooltip from "@radix-ui/react-tooltip";
import {
  type ActionFunctionArgs,
  type LinksFunction,
  data,
  Link,
  useFetcher,
  useLocation,
  useNavigate,
} from "react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { isPublicHome } from "../../indexing.mjs";
import { resolveToken } from "~/utils/share.server";
import { beginFileReceive, createPastedFile, withFileHistoryLock } from "~/utils/files.local";
import type { PublicShare } from "~/utils/files.local";
import { receiveFile } from "~/utils/webtorrent.client";
import { DownloadLinks } from "~/components/TransferStatus";
import { usePageNavigation } from "~/utils/use-page-navigation";
import tokenInputStyles from "~/styles/token-input.css?url";

export const links: LinksFunction = () => [{ rel: "stylesheet", href: tokenInputStyles }];

interface HomeActionData {
  error?: string;
  intent?: "acquireMagnet" | "acquireToken";
  type?: "text" | "file" | null;
  textId?: string;
  fileId?: string;
  shareId?: string;
  share?: PublicShare;
  token?: string;
  magnet?: string | null;
}

type TokenStatus = string | { textId: string };

export const action = async ({ request }: ActionFunctionArgs) => {
  const formData = await readBoundedForm(request);
  const intent = formData.get("intent");

  if (intent === "acquireMagnet") {
    const token = formData.get("token");
    if (typeof token !== "string" || !token) {
      return data({ error: "Token is required" }, { status: 400 });
    }
    const result = await resolveToken(token, true, true);
    if (result?.type === "text") {
      return data({ intent, textId: result.share.id, magnet: null, type: "text" });
    }
    if (result?.type === "file") {
      return data({ intent, share: result.share, shareId: result.share.id, fileId: result.share.id, token: result.share.token, magnet: result.share.magnet, type: "file" });
    }
    return data({ intent, magnet: null, type: null });
  }

  return data({ error: "Unknown intent" }, { status: 400 });
};

export default function Index() {
  const location = useLocation();
  const navigate = useNavigate();
  const { data } = useFetcher<HomeActionData>();
  const capturePage = usePageNavigation();
  const [lookupPending, setLookupPending] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [tokenValue, setTokenValue] = useState("");
  const [tokenStatus, setTokenStatus] = useState<TokenStatus>("");
  const [tokenError, setTokenError] = useState(false);
  const inputValueRef = useRef("");
  const requestedRef = useRef<{ value: string; type: "token" | "magnet"; expectedShareId?: string; intent: ReturnType<typeof beginFileReceive>; controller: AbortController }>();
  const debounceRef = useRef<ReturnType<typeof setTimeout>>();
  const restoreFetcher = useFetcher<{ success?: boolean; url?: string; error?: string }>();
  const { submit: restore, state: restoreState, data: restoreData } = restoreFetcher;
  const restoreHandledRef = useRef(false);
  const restoreOrigin = useRef<() => boolean>();
  const handledDataRef = useRef<HomeActionData>();
  const shownMessageKeyRef = useRef<string>();
  const handledTokenRef = useRef<string>();
  const linkedShareRef = useRef<string>();

  const handleDownload = useCallback((raw: string, type: "token" | "magnet", expectedShareId?: string) => {
    const value = raw.trim();
    if (!value) return;
    clearTimeout(debounceRef.current);
    if (requestedRef.current?.value === value && requestedRef.current.type === type && requestedRef.current.expectedShareId === expectedShareId && !requestedRef.current.intent.changed()) return;
    requestedRef.current?.controller.abort();
    if (type === "token" && !/^\d{1,6}$/.test(value)) {
      requestedRef.current = undefined;
      setLookupPending(false);
      setTokenError(true);
      setTokenStatus("Use a token with 1–6 digits.");
      return;
    }
    const intent = beginFileReceive(expectedShareId);
    const request = { value, type, expectedShareId, intent, controller: new AbortController() };
    const isCurrentPage = capturePage();
    requestedRef.current = request;
    setTokenError(false);
    setLookupPending(true);
    setTokenStatus(type === "token" ? "Finding your share…" : "Connecting to peers…");
    const current = () => requestedRef.current === request &&
      (type === "magnet" || inputValueRef.current.trim() === value);
    const status = (message: TokenStatus, error = false) => {
      if (!mountedRef.current || !current()) return;
      setTokenStatus(message);
      setTokenError(error);
    };
    // Accepted receives outlive this view. Editing the token supersedes only a
    // pending lookup; navigating to another page never cancels a transfer.
    void (async () => {
      if (type === "magnet") {
        await receiveFile(value, (torrent, isCurrent, backup) => {
          // Publish only once real torrent metadata is available. An infoHash-
          // only magnet must not freeze blank metadata into an immutable share.
          const body = new URLSearchParams({
            intent: "acquireToken", magnet: torrent.magnetURI,
            filename: torrent.name, filesize: String(torrent.length),
            filetype: torrent.files[0]?.type || "",
          });
          void fetch("/api/new/token", { method: "POST", body, signal: AbortSignal.timeout(30000) })
            .then(async (response) => {
              const result: HomeActionData = await response.json();
              if (!response.ok || !result.share) throw new Error(result.error || "Could not save this share");
              // Removing a known personal record while peers are unavailable
              // must not be undone by delayed torrent metadata.
              const share = result.share;
              await withFileHistoryLock(({ rememberShare }) => {
                if (!isCurrent()) return;
                rememberShare(share, "receive");
                backup();
              });
            }).catch(() => toast.error("The transfer continues, but its share could not be saved. Paste the magnet again to retry."));
        });
        status("");
        return;
      }
      const body = new URLSearchParams({ intent: "acquireMagnet", token: value });
      if (expectedShareId !== undefined) body.set("expectedShareId", expectedShareId);
      const response = await fetch("/api/new/token", {
        method: "POST", body,
        signal: AbortSignal.any([request.controller.signal, AbortSignal.timeout(30000)]),
      });
      const result: HomeActionData = await response.json();
      if (!current()) return;
      if (!response.ok || result.error) throw new Error(result.error || "Could not find this share. Try again.");
      if (result.type === "text" && result.textId) {
        status({ textId: result.textId });
        if (isCurrentPage()) navigate(`/texts/${result.textId}`);
        return;
      }
      if (!result.magnet || !result.share) {
        status("No share found. Check the token and try again.", true);
        return;
      }
      status("Share found. Connecting to peers…");
      const share = result.share;
      await intent.identify(share.id);
      const accepted = await withFileHistoryLock(({ rememberShare }) => {
        if (!current() || !intent.allows(share.id)) return;
        try { rememberShare(share, "receive"); } catch { /* Storage failure must not stop an accepted download. */ }
        return { transfer: receiveFile(share.magnet) };
      });
      await accepted?.transfer;
      status("");
    })().catch((error: unknown) => {
      if (!current()) return;
      const message = error instanceof Error ? error.message : "Could not start file sharing. Try again.";
      status(message, true);
      if (!mountedRef.current) toast.error(message);
    }).finally(() => {
      intent.close();
      if (requestedRef.current !== request) return;
      requestedRef.current = undefined;
      if (mountedRef.current) setLookupPending(false);
    });
  }, [capturePage, navigate]);

  const changeToken = (value: string) => {
    linkedShareRef.current = undefined;
    inputValueRef.current = value;
    setTokenValue(value);
    const invalid = Boolean(value.trim()) && !/^\d{1,6}$/.test(value.trim());
    setTokenError(invalid);
    setTokenStatus(invalid ? "Use a token with 1–6 digits." : "");
    requestedRef.current?.controller.abort();
    requestedRef.current = undefined;
    setLookupPending(false);
    clearTimeout(debounceRef.current);
    if (/^\d{6}$/.test(value.trim())) {
      debounceRef.current = setTimeout(() => handleDownload(value, "token"), 600);
    }
  };
  useEffect(() => () => clearTimeout(debounceRef.current), []);

  useEffect(() => {
    const handlePaste = async (event: ClipboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.closest("textarea, [contenteditable=true]") || (target instanceof HTMLInputElement && target.name !== "token"))) return;
      const file = event.clipboardData?.files.item(0);
      if (file) {
        event.preventDefault();
        try {
          const isCurrentPage = capturePage();
          const draft = await createPastedFile(file);
          if (isCurrentPage()) navigate(`/files/${draft.id}/edit`);
        } catch {
          // The local store reports write failures to the user.
        }
        return;
      }

      const text = event.clipboardData?.getData("text/plain").trim();
      if (!text) return;
      if (/^\d+$/.test(text)) {
        event.preventDefault();
        linkedShareRef.current = undefined;
        inputValueRef.current = text;
        setTokenValue(text);
        handleDownload(text, "token");
      } else if (text.startsWith("magnet:?")) {
        event.preventDefault();
        handleDownload(text, "magnet");
      }
    };
    document.addEventListener("paste", handlePaste);
    return () => document.removeEventListener("paste", handlePaste);
  }, [capturePage, handleDownload, navigate]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const token = params.get("token");
    if (!token || handledTokenRef.current === location.search) return;
    handledTokenRef.current = location.search;
    inputValueRef.current = token;
    setTokenValue(token);
    linkedShareRef.current = params.get("shareId") ?? undefined;
    handleDownload(token, "token", linkedShareRef.current);
  }, [location.search, handleDownload]);

  useEffect(() => {
    if (restoreState === "submitting" || restoreState === "loading") {
      restoreHandledRef.current = false;
      return;
    }
    if (!restoreData || restoreHandledRef.current) return;
    restoreHandledRef.current = true;
    if (restoreData.success && restoreData.url) {
      toast.success("Restored");
      if (restoreOrigin.current?.()) navigate(restoreData.url);
    } else if (restoreData.error) toast.error(restoreData.error);
  }, [restoreData, restoreState, navigate]);

  useEffect(() => {
    const search = new URLSearchParams(location.search);
    const message = search.get("message");
    const undoId = search.get("undoId");
    const undoType = search.get("undoType");
    const key = `${location.pathname}:${location.search}`;
    if (!message || shownMessageKeyRef.current === key) return;
    shownMessageKeyRef.current = key;
    if (message === "Deleted" && undoId && (undoType === "file" || undoType === "text")) {
      toast.success("Deleted", {
        action: {
          label: "Undo",
          onClick: () => {
            restoreOrigin.current = capturePage("/");
            restore({ undoId, undoType }, { method: "POST", action: "/api/restore" });
          },
        },
      });
    } else if (message === "Deleted") {
      toast.success("Deleted");
    } else toast.info(message);
    window.history.replaceState({}, "", location.pathname);
  }, [capturePage, location, restore]);

  useEffect(() => {
    if (!data || handledDataRef.current === data) return;
    if (data.error) {
      handledDataRef.current = data;
      toast.error(data.error);
      return;
    }
  }, [data]);


  return (
    <div id="index-page">
      <div className="token-input-area">
        <form className="token-receive-form" data-error={tokenError} onSubmit={(event) => {
          event.preventDefault();
          if (!lookupPending) handleDownload(inputValueRef.current, "token", linkedShareRef.current);
        }}>
          <Tooltip.Provider delayDuration={250}>
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <input
                  type="text"
                  name="token"
                  aria-label="Share token"
                  placeholder="Share token"
                  inputMode="numeric"
                  autoComplete="off"
                  spellCheck={false}
                  value={tokenValue}
                  onChange={(event) => changeToken(event.target.value)}
                  onPaste={(event) => {
                    const text = event.clipboardData.getData("text/plain").trim();
                    const type = /^\d+$/.test(text) ? "token" : text.startsWith("magnet:?") ? "magnet" : null;
                    if (!type) return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (type === "token") {
                      linkedShareRef.current = undefined;
                      inputValueRef.current = text;
                      setTokenValue(text);
                    }
                    handleDownload(text, type);
                  }}
                  aria-errormessage={tokenError ? "token-input-hint" : undefined}
                  aria-invalid={tokenError}
                  aria-busy={lookupPending}
                  id="tokenInput"
                />
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content className="token-input-tooltip" side="top" sideOffset={8} collisionPadding={12}>
                  Paste a token, or enter it and select Receive.
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          </Tooltip.Provider>
          <button type="submit" className="token-receive-button" disabled={!/^\d{1,6}$/.test(tokenValue.trim()) || lookupPending}>
            Receive
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M3 8h9m-4-4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </form>
        {tokenStatus && <span id="token-input-hint" className="token-input-hint" data-error={tokenError} role="status">
          {typeof tokenStatus === "string" ? tokenStatus : <Link to={`/texts/${tokenStatus.textId}`}>Open shared text</Link>}
        </span>}
      </div>
      <DownloadLinks />
      <div className="footer">
        {isPublicHome(location.pathname, location.search) && (
          <a className="visitor-badge" href="https://visitorbadge.io/status?path=https%3A%2F%2Fw2w.space%2F">
            <img src="https://api.visitorbadge.io/api/combined?path=https%3A%2F%2Fw2w.space%2F&countColor=%2337d67a&style=plastic&labelStyle=none" alt="Visitor badge" />
          </a>
        )}
        <a className="github-link" href="https://janerubbishtoeat.github.io/W2W.SPACE/#why-w2w">| Why W2W?</a>
        <a className="github-link" href="https://github.com/JANERUBBISHTOEAT/W2W.SPACE">| View on GitHub</a>
      </div>
    </div>
  );
}
