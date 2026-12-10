export function App() {
  return (
    <main>
      <header>
        <h1>HTTP Monitor</h1>
        <p>A scheduled check of one endpoint, every five minutes.</p>
      </header>
      <section aria-labelledby="history-heading">
        <h2 id="history-heading">Check history</h2>
        <p className="notice">
          History is not available yet. Checks are not being recorded.
        </p>
      </section>
    </main>
  )
}
