import type { ActionFunctionArgs } from "react-router";
import { readBoundedBody } from "~/utils/request-body.server";
import { missingTextShares } from "~/utils/share.server";

const textId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const headers = { "Cache-Control": "no-store" };
const invalid = () => Response.json({ error: "Invalid text identifiers" }, { status: 400, headers });

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } });
  let payload: { ids?: unknown } | null;
  try {
    const bytes = await readBoundedBody(request, 1300);
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof Response) return error;
    return invalid();
  }
  if (!Array.isArray(payload?.ids) || payload.ids.length < 1 || payload.ids.length > 24 ||
      !payload.ids.every((id): id is string => typeof id === "string" && textId.test(id))) return invalid();
  try {
    return Response.json({ missing: await missingTextShares([...new Set(payload.ids)]) }, { headers });
  } catch {
    return Response.json({ error: "Text status unavailable" }, { status: 503, headers });
  }
};
