// WebKit requires the clipboard call itself to run during the click. It can
// wait on the verification result inside a promised ClipboardItem.
export async function copyVerifiedToken(verify: () => Promise<string>): Promise<void> {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const text = verify().then(token => new Blob([token], { type: "text/plain" }));
    await Promise.all([text, navigator.clipboard.write([new ClipboardItem({ "text/plain": text })])]);
  } else {
    const token = await verify();
    await navigator.clipboard.writeText(token);
  }
}
