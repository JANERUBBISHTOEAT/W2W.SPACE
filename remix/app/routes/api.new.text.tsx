import { redirect, type ActionFunctionArgs } from "react-router";
import { createEmptyText } from "~/utils/text.server";
import { createTextShare, ShareValidationError } from "~/utils/share.server";
import { getTextTitle } from "~/utils/text-title";
import { isTextLanguage } from "~/utils/text-language";
import { FIELD_MAX_SIZE, TEXT_MAX_SIZE } from "~/utils/constants";

// JSON escape sequences can expand a valid text backup up to sixfold.
async function readRestoreBody(request: Request) {
  const limit = 6 * (TEXT_MAX_SIZE + FIELD_MAX_SIZE) + 512;
  if (!request.body || Number(request.headers.get("Content-Length")) > limit) throw new ShareValidationError("Backup is too large");
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        throw new ShareValidationError("Backup is too large");
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(""));
  } finally { reader.releaseLock(); }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.headers.get("Content-Type")?.startsWith("application/json")) {
    try {
      const value = await readRestoreBody(request);
      if (value?.intent !== "restore" || typeof value.content !== "string" || (value.title !== undefined && typeof value.title !== "string") ||
          (value.language !== undefined && !isTextLanguage(value.language))) {
        return Response.json({ error: "Invalid text backup" }, { status: 400 });
      }
      const text = await createTextShare(value.content, { title: value.title, language: value.language });
      return Response.json({ id: text.id, token: text.token, title: getTextTitle(text), lastAccessedAt: text.lastAccessedAt },
        { status: 201, headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ShareValidationError) return Response.json({ error: "Invalid text backup" }, { status: 400 });
      throw error;
    }
  }
  const text = await createEmptyText();
  return redirect(`/texts/${text.id}`);
};
