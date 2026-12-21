// What both runtime adapters serve: a service contract's dispatcher (`serveService`), or any other `{ fetch }`.

/** Runtime-neutral background-work capability available while handling a request. */
export interface RequestExecutionContext {
	waitUntil(promise: Promise<unknown>): void
	/**
	 * Sets this request's connection idle timeout, in seconds (Bun's `server.timeout`): a relay that waits on its
	 * upstream for longer than the default would be cut. Absent where the runtime bounds a request otherwise.
	 */
	idleTimeout?(seconds: number): void
}

export interface FetchService<Env> {
	fetch(request: Request, env: Env, exec: RequestExecutionContext): Promise<Response>
}
