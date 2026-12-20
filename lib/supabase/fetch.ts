// A fetch for the Supabase client that gives up after 5 seconds. Without it a
// request to an Auth server that does not answer waits for the platform limit.
const TIMEOUT_MS = 5_000

export function fetchWithTimeout(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  return fetch(input, { ...init, signal })
}
