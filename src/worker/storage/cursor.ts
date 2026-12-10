// A cursor is a versioned saved ID in base64url. Clients treat it as opaque.

export function encodeCursor(id: number): string {
  // The prefix and digits never produce `+` or `/`.
  return btoa(`v1:${id}`).replace(/=+$/, '')
}

// Returns null for anything `encodeCursor` could not have produced.
export function decodeCursor(cursor: string): number | null {
  let text: string
  try {
    text = atob(cursor)
  } catch {
    return null
  }
  const id = Number(/^v1:([1-9]\d*)$/.exec(text)?.[1])
  return Number.isSafeInteger(id) && encodeCursor(id) === cursor ? id : null
}
