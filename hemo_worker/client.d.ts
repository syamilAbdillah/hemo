export type Kind = { sort: "Aggregate" | "Saga" | "View" | "Decision"; state: unknown; command: unknown; event: unknown; rejection: unknown }
type Of<C, S extends Kind["sort"]> = { [K in keyof C]: C[K] extends { sort: S } ? K : never }[keyof C] & string
type Sends<C> = Of<C, "Aggregate" | "Saga" | "Decision">
type Reads<C> = Of<C, "Aggregate" | "Saga" | "View">
type Part<C, K extends keyof C, P extends keyof Kind> = C[K] extends Kind ? C[K][P] : never

export type At = { stream: string; version: number }
/** Where a command was recorded. Pass it on as `atLeast` to read what it led to. */
export type Sent = At & { ok: true; all: At[] }
export type Rejected<R> = { ok: false; rejected: R }
export type Meta = { stream: string; seq: number; at_ms: number; command_id: string; actor: string; root: string }
export type Entry<E> = { meta: Meta; event: E }
export type Current<S> = { version: number; state: S }
type AtLeast = { atLeast?: At | At[] }
type Follow = { onEnd?: (why: HemoError) => void }

export class HemoError extends Error {
  status: number
  error: string
  detail: string
}

export type Client<C> = {
  /** Sends a command until there is an answer, and always with the same key, so it counts once. Give a `key` of
   *  your own to go on after a reload. */
  send<K extends Sends<C>>(kind: K, command: Part<C, K, "command">, options?: { key?: string }): Promise<Sent | Rejected<Part<C, K, "rejection">>>
  /** Has it sent `at` a time, in milliseconds since 1970. */
  send<K extends Sends<C>>(kind: K, command: Part<C, K, "command">, options: { key: string; at: number }): Promise<{ ok: true; scheduled: boolean }>
  unschedule<K extends Sends<C>>(kind: K, id: string, key: string): Promise<boolean>
  state<K extends Reads<C>>(kind: K, id: string, options?: AtLeast): Promise<Current<Part<C, K, "state">>>
  events<K extends Reads<C>>(kind: K, id: string, options?: AtLeast & { after?: number; limit?: number }): Promise<{ version: number; after: number; items: Entry<Part<C, K, "event">>[] }>
  query<Row = Record<string, unknown>>(name: string, params?: Record<string, string | number>, options?: AtLeast): Promise<Row[]>
  /** The state now and after every change, until the function it returns is called. */
  watch<K extends Reads<C>>(kind: K, id: string, take: (now: Current<Part<C, K, "state">>) => void, options?: Follow): () => void
  watchEvents<K extends Reads<C>>(kind: K, id: string, take: (entry: Entry<Part<C, K, "event">>) => void, options?: Follow & { after?: number }): () => void
}

export function connect<C>(url: string, options?: { token?: string | (() => string | undefined | Promise<string | undefined>); timeout?: number; fetch?: typeof fetch; WebSocket?: unknown }): Client<C>
