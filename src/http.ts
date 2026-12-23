/** Parse an HTTP request target. Returns null if it is malformed, such as `*`. */
export function parseRequestUrl(target: string | undefined): URL | null {
  const raw = target ?? "/";
  try {
    // Join origin-form targets as text: `new URL("//", base)` would read `//` as a host and throw.
    return new URL(raw.startsWith("/") ? `http://127.0.0.1${raw}` : raw);
  } catch {
    return null;
  }
}
