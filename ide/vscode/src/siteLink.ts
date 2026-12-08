/**
 * Marks a link to redbison.dev with where it came from, so a visit that
 * starts in the editor shows up as one in the site's analytics. Without
 * it the browser sends no referrer and the visit is counted as "direct":
 * in the extension's first two weeks the site could attribute no visits to it.
 *
 * Only links the extension opens are tagged. Catalogue
 * data (`tool.url`) stays the bare page address, because other code and
 * people copy it on.
 */
const SITE = 'https://redbison.dev';

export function siteLink(url: string, source = 'vscode', medium = 'app'): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.origin !== SITE || parsed.searchParams.has('utm_source')) return url;
  parsed.searchParams.set('utm_source', source);
  parsed.searchParams.set('utm_medium', medium);
  return parsed.toString();
}
