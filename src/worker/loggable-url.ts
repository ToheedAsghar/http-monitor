// Credentials and query strings may hold secrets, so logs carry neither.
export function loggableUrl(value: string): string | null {
  if (!URL.canParse(value)) return null
  const { protocol, origin, pathname } = new URL(value)
  return protocol === 'http:' || protocol === 'https:'
    ? origin + pathname
    : null
}
