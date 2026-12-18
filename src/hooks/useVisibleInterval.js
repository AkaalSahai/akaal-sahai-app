import { useEffect, useRef } from 'react'

// Like setInterval, but only while the page is actually on screen. When the
// tab is hidden or the phone is locked it stops asking the server; when the
// person comes back it refreshes straight away if it's due. Added 17-12-2026:
// screens left open in the background were adding load at class peak.
// Does NOT do the first load - the page still does that itself.
export function useVisibleInterval(callback, ms, enabled = true) {
  const cbRef = useRef(callback)
  useEffect(() => { cbRef.current = callback }, [callback])

  useEffect(() => {
    if (!enabled || !ms) return
    let timer = null
    let last = Date.now()
    const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible'
    const tick = () => { last = Date.now(); cbRef.current() }
    const start = () => { if (!timer) timer = setInterval(tick, ms) }
    const stop  = () => { clearInterval(timer); timer = null }
    const onVisibility = () => {
      if (isVisible()) {
        if (Date.now() - last >= ms) tick()
        start()
      } else stop()
    }
    if (isVisible()) start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => { stop(); document.removeEventListener('visibilitychange', onVisibility) }
  }, [ms, enabled])
}
