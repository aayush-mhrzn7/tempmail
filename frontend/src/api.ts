export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// JSON fetch that throws ApiError with the server's `detail` message on failure.
export async function api<T = unknown>(url: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const hasBody = init?.body !== undefined
  const res = await fetch(url, {
    method: init?.method ?? 'GET',
    headers: hasBody ? { 'Content-Type': 'application/json' } : undefined,
    body: hasBody ? JSON.stringify(init.body) : undefined,
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(res.status, typeof data?.detail === 'string' ? data.detail : `Request failed (${res.status})`)
  return data as T
}

export function errorText(e: unknown): string {
  return e instanceof ApiError ? e.message : 'Could not reach the server.'
}
