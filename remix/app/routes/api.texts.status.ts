import type { ActionFunctionArgs } from "react-router";
import { missingTextShares } from "~/utils/share.server";

const textId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const headers = { "Cache-Control": "no-store" };
const invalid = () => Response.json({ error: "Invalid text identifiers" }, { status: 400, headers });

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } });
  let payload: { ids?: unknown } | null;
  try {
    if (Number(request.headers.get("Content-Length")) > 1300) return invalid();
    const raw = await request.text();
    if (raw.length > 1300) return invalid();
    payload = JSON.parse(raw);
  } catch { return invalid(); }
  if (!Array.isArray(payload?.ids) || payload.ids.length < 1 || payload.ids.length > 24 ||
      !payload.ids.every((id): id is string => typeof id === "string" && textId.test(id))) return invalid();
  try {
    return Response.json({ missing: await missingTextShares([...new Set(payload.ids)]) }, { headers });
  } catch {
    return Response.json({ error: "Text status unavailable" }, { status: 503, headers });
  }
};
