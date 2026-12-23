/** Innocuous control module: no seeded flaw. */
export function cacheKey(parts: string[]): string {
  return parts.join(":");
}
