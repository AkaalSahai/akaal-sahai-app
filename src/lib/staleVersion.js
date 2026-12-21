// When the app is updated, the old screen files are replaced. A phone that
// kept the app open across an update then fails to load a screen it hasn't
// opened yet ("text/html is not a valid JavaScript MIME type", "Importing a
// module script failed", "Failed to fetch dynamically imported module").
// Reloading picks up the new version. Added 21-12-2026.

const KEY = 'as-stale-reload-at'
const MIN_GAP_MS = 30000 // never reload more than once every 30s (no loops)

export function isStaleVersionError(err) {
  const msg = `${err?.message || err || ''}`
  return /not a valid JavaScript MIME type|Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Unable to preload CSS|ChunkLoadError/i.test(msg)
}

// Returns true if a reload was started.
export function reloadForNewVersion() {
  let last = 0
  try { last = Number(sessionStorage.getItem(KEY)) || 0 } catch { /* storage blocked */ }
  if (Date.now() - last < MIN_GAP_MS) return false
  try { sessionStorage.setItem(KEY, String(Date.now())) } catch { return false } // can't guard -> don't risk a loop
  window.location.reload()
  return true
}
