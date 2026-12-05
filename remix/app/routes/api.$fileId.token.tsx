import { readFileShareForm } from "~/utils/request-body.server";
import { type ActionFunctionArgs } from "react-router";
import { accessShare, publishShare, resolveToken, verifyShareToken, ShareValidationError } from "~/utils/share.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const form = await readFileShareForm(request);
  const intent = form.get("intent");
  try {
    if (intent === "acquireToken") {
      const magnet = form.get("magnet");
      if (typeof magnet !== "string") throw new ShareValidationError("A valid magnet link is required");
      const string = (key: string) => typeof form.get(key) === "string" ? form.get(key) as string : undefined;
      const size = string("filesize");
      const share = await publishShare({ magnet, filename: string("filename"), type: string("filetype"), size: size === undefined ? undefined : Number(size) });
      return Response.json({ intent, type: "file", share, shareId: share.id, fileId: share.id, token: share.token, magnet: share.magnet });
    }
    if (intent === "verifyTextToken") {
      const token = form.get("token");
      const textId = form.get("textId");
      if (typeof textId !== "string" || !/^[a-f\d-]{36}$/i.test(textId) ||
          typeof token !== "string" || !/^\d{1,6}$/.test(token)) {
        throw new ShareValidationError("A text ID and sharing token are required");
      }
      const verified = await verifyShareToken("text", textId, token);
      return new Response(null, {
        status: verified ? 204 : 410,
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (intent === "acquireMagnet") {
      const token = form.get("token");
      if (typeof token !== "string" || !/^\d{1,6}$/.test(token)) throw new ShareValidationError("A token of 1–6 digits is required");
      const expected = form.get("expectedShareId");
      let share;
      if (expected !== null) {
        if (typeof expected !== "string" || !/^[0-9a-f]{40}$/.test(expected)) throw new ShareValidationError("Invalid file identifier");
        share = await accessShare(expected, token);
      } else {
        const result = await resolveToken(token, true, true);
        if (result?.type === "text") return Response.json({ intent, type: "text", textId: result.share.id, magnet: null, token });
        share = result?.share;
      }
      if (!share) return Response.json({ intent, type: null, magnet: null, token });
      return Response.json({ intent, type: "file", share, shareId: share.id, fileId: share.id, token, magnet: share.magnet });
    }
    return Response.json({ error: "Unknown intent" }, { status: 400 });
  } catch (error) {
    if (error instanceof ShareValidationError) return Response.json({ error: error.message }, { status: 400 });
    throw error;
  }
};
