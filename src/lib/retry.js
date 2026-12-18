// Retry a Supabase request when the failure is temporary - the server busy
// at class peak (statement timeout, "upstream request timeout") or the phone
// briefly losing signal ("Load failed" / "Failed to fetch"). Permission
// errors, check failures and other real "no" answers are NOT retried.
// Added 17-12-2026 after Fri/Sat peaks dropped hundreds of saves.

const TRANSIENT_CODES = new Set([
  '57014',    // statement timeout
  'PGRST003', // timed out waiting for a free database connection
  '40001',    // serialization failure
  '40P01',    // deadlock
  '55P03',    // lock not available
  '53300',    // too many connections
  '08000', '08003', '08006', '08001', // connection problems
])

// status is the HTTP status from the Supabase result (0 = never reached the server)
export function isTransientError(error, status) {
  if (!error) return false
  if (TRANSIENT_CODES.has(error.code)) return true
  status = status ?? error.status ?? error.statusCode
  if (status === 0 || status === 502 || status === 503 || status === 504 || status === 520 || status === 544) return true
  return /timeout|timed out|load failed|failed to fetch|networkerror|network request failed|fetch failed/i
    .test(`${error.message || ''} ${error.details || ''}`)
}

const sleep = ms => new Promise(res => setTimeout(res, ms))

// run() must return a Supabase-style { data, error } (build the query inside
// it - a query object can only be sent once). Tries once, then after each
// delay. shouldContinue() lets the caller stop early (e.g. the teacher has
// tapped that child again, so this older save no longer matters); the result
// then has superseded: true.
export async function withRetry(run, { delays = [1000, 2000, 4000], shouldContinue = () => true } = {}) {
  let result
  for (let attempt = 0; ; attempt++) {
    try {
      result = await run()
    } catch (err) {
      result = { data: null, error: err }   // fetch itself threw
    }
    if (!result?.error || !isTransientError(result.error, result.status) || attempt >= delays.length) return result
    await sleep(delays[attempt])
    if (!shouldContinue()) return { ...result, superseded: true }
  }
}
