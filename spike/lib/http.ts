import { getStore } from './store'

/** JSON response that always carries the active store type in `x-spike-store`. */
export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  headers.set('x-spike-store', getStore().backend)
  return Response.json(data, { ...init, headers })
}

export function withStoreHeader(res: Response): Response {
  const headers = new Headers(res.headers)
  headers.set('x-spike-store', getStore().backend)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
