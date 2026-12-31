/** Wanderlog writes links to its own site, and some others, without the front part. */
export function absoluteUrl(url: string): string {
  if (url.startsWith("//")) return `https:${url}`;
  return url.startsWith("/") ? `https://wanderlog.com${url}` : url;
}
