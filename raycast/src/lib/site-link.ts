/**
 * Marks a link to redbison.dev with where it came from, so a visit that
 * starts in Raycast shows up as one in the site's analytics. Without
 * it the browser sends no referrer and the visit is counted as "direct", so
 * it cannot be attributed to the extension.
 *
 * Only links the extension opens in the browser are tagged. Copied URLs and
 * Markdown links stay the bare page address, because people paste those
 * into their own notes and documents.
 */
const SITE = "https://redbison.dev";

export function siteLink(url: string, source = "raycast", medium = "app"): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.origin !== SITE || parsed.searchParams.has("utm_source")) return url;
  parsed.searchParams.set("utm_source", source);
  parsed.searchParams.set("utm_medium", medium);
  return parsed.toString();
}
