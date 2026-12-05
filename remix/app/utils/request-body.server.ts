import { FIELD_MAX_SIZE, MAGNET_MAX_SIZE, TEXT_MAX_SIZE } from "./constants";

function tooLarge() {
  return new Response("Request body is too large", { status: 413, headers: { Connection: "close" } });
}

/** Bound the actual wire bytes, including when a client omits Content-Length. */
export async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("Content-Length")) > limit) {
    throw tooLarge();
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  let body = new Uint8Array(Math.min(8192, limit));
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const nextLength = length + value.byteLength;
      if (nextLength > limit) {
        // Stop pulling. The HTTP boundary closes incomplete uploads after sending the 413.
        throw tooLarge();
      }
      if (nextLength > body.byteLength) {
        const grown = new Uint8Array(Math.min(limit, Math.max(nextLength, body.byteLength * 2)));
        grown.set(body.subarray(0, length));
        body = grown;
      }
      body.set(value, length);
      length = nextLength;
    }
  } finally {
    reader.releaseLock();
  }
  return body.subarray(0, length);
}

export async function readBoundedForm(request: Request, fieldBytes = 8 * FIELD_MAX_SIZE): Promise<FormData> {
  const contentType = request.headers.get("Content-Type") ?? "";
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "multipart/form-data" && mediaType !== "application/x-www-form-urlencoded") {
    throw new Response("Expected form data", { status: 400 });
  }
  // Each URL-encoded byte can occupy three wire bytes. Multipart sections
  // have headers and boundaries in addition to their unescaped fields.
  const limit = mediaType === "application/x-www-form-urlencoded" ? fieldBytes * 3 + 4096 : fieldBytes + 8192;
  const bytes = await readBoundedBody(request, limit);
  try {
    return await new Response(bytes, { headers: { "Content-Type": contentType } }).formData();
  } catch {
    throw new Response("Malformed form data", { status: 400 });
  }
}

export function readFileShareForm(request: Request) {
  return readBoundedForm(request, MAGNET_MAX_SIZE + 4 * FIELD_MAX_SIZE);
}

export function readTextSaveForm(request: Request) {
  return readBoundedForm(request, TEXT_MAX_SIZE + 4 * FIELD_MAX_SIZE);
}
