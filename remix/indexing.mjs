// Shared by the production HTTP adapter and the SSR/client document head.
// New routes and unrecognised query keys are private by default.
export const canonicalHome = "https://w2w.space/";
export const privateRobots = "noindex, nofollow";

const marketing = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_id", "utm_term",
  "utm_content", "gclid", "fbclid",
]);

/** @param {string} pathname @param {string} search */
export function isPublicHome(pathname, search) {
  if (pathname !== "/") return false;
  for (const key of new URLSearchParams(search).keys()) {
    if (!marketing.has(key)) return false;
  }
  return true;
}
