import { useCallback, type RefObject } from 'react'

type Props = {
  message: string
  retrying: boolean
  onRetry: () => void
  // Takes focus if this notice goes away while it holds it.
  fallback: RefObject<HTMLElement | null>
}

export function RetryNotice({ message, retrying, onRetry, fallback }: Props) {
  // React runs the returned cleanup just before it removes the node.
  const keepFocus = useCallback(
    (node: HTMLDivElement) => () => {
      if (node.contains(document.activeElement)) fallback.current?.focus()
    },
    [fallback],
  )

  return (
    <div ref={keepFocus} className="notice">
      {/* The button is outside, so its label changing is not announced. */}
      <p role="alert">{message}</p>
      <button
        type="button"
        // Not `disabled`, which would drop keyboard focus.
        aria-disabled={retrying}
        onClick={() => {
          if (!retrying) onRetry()
        }}
      >
        {retrying ? 'Retrying…' : 'Try again'}
      </button>
    </div>
  )
}
