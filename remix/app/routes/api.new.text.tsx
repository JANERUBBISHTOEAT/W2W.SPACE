import { redirect, type ActionFunctionArgs } from "react-router";
import { createEmptyText } from "~/utils/text.server";
import { createTextShare, ShareValidationError } from "~/utils/share.server";
import { getTextTitle } from "~/utils/text-title";
import { isTextLanguage } from "~/utils/text-language";
import { FIELD_MAX_SIZE, TEXT_MAX_SIZE } from "~/utils/constants";
import { readBoundedBody } from "~/utils/request-body.server";

// JSON escape sequences can expand a valid text backup up to sixfold.
async function readRestoreBody(request: Request) {
  const limit = 6 * (TEXT_MAX_SIZE + FIELD_MAX_SIZE) + 512;
  const bytes = await readBoundedBody(request, limit);
  return JSON.parse(new TextDecoder().decode(bytes));
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const mediaType = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType === "application/json") {
    try {
      const value = await readRestoreBody(request);
      if (value?.intent !== "restore" || typeof value.content !== "string" || (value.title !== undefined && typeof value.title !== "string") ||
          (value.language !== undefined && !isTextLanguage(value.language))) {
        return Response.json({ error: "Invalid text backup" }, { status: 400 });
      }
      const text = await createTextShare(value.content, { title: value.title, language: value.language });
      return Response.json({ id: text.id, token: text.token, title: getTextTitle(text), revision: text.revision ?? 0, lastAccessedAt: text.lastAccessedAt },
        { status: 201, headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      if (error instanceof Response) return error;
      if (error instanceof SyntaxError || error instanceof ShareValidationError) return Response.json({ error: "Invalid text backup" }, { status: 400 });
      throw error;
    }
  }
  if (mediaType && mediaType !== "application/x-www-form-urlencoded" && mediaType !== "multipart/form-data") {
    return Response.json({ error: "Unsupported content type" }, { status: 415 });
  }
  const text = await createEmptyText();
  return redirect(`/texts/${text.id}`);
};
