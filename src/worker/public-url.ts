// An http or https URL without its credentials, query string and fragment, any
// of which may hold a secret. Used for everything a log or a response shows.
// The path is kept, so it must not carry one.
export function publicUrl(value: string): string | null {
  if (!URL.canParse(value)) return null
  const { protocol, origin, pathname } = new URL(value)
  return protocol === 'http:' || protocol === 'https:'
    ? origin + pathname
    : null
}
