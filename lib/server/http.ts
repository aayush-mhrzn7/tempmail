import { NextResponse } from 'next/server'

/** Thrown in a route handler to answer with `{ detail }` and this status, the shape the page expects. */
export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** Wraps a route handler: plain objects become JSON, and errors become `{ detail }`. */
export function route<A extends unknown[]>(handler: (...args: A) => Promise<unknown> | unknown) {
  return async (...args: A): Promise<Response> => {
    try {
      const result = await handler(...args)
      return result instanceof Response ? result : NextResponse.json(result)
    } catch (e) {
      if (e instanceof HttpError) return NextResponse.json({ detail: e.message }, { status: e.status })
      console.error(e)
      return NextResponse.json({ detail: 'Server error' }, { status: 500 })
    }
  }
}

/** The JSON body as an object, or a 400. */
export async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object')
  return body as Record<string, unknown>
}

export function str(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string') throw new HttpError(400, `${key} must be a string`)
  return value
}
