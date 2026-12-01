// The BUN entrypoint — the IAM service as a long-running process.
//
// The sibling of `src/index.ts`, not a fork of it. Both use the same application and jobs:
//
//   createIamApp  (src/app.ts)     — `/auth/*`, the JWKS, `/admin/*`, and optional Bun transports.
//   createIamRpc  (src/rpc.ts)     — the `IamRpc` object. A service binding on Workers; here it is
//                                    reached over HTTP via `handleRpcHttp`, which authenticates the
//                                    transport with a shared secret because HTTP has no equivalent of
//                                    a binding's unreachability. See the header of `rpc-http.ts`.
//   runIamMaintenance (src/cron.ts) — the `scheduled` handler's work. NOT scheduled from in here: the
//                                    platform cron drives it (`run.crontab` → `node/prune.ts`), which
//                                    is the same shape as `triggers.crons` driving `scheduled`.
//   runAuditExport (src/audit-export) — the audit export, a loop in every process; a database lease
//                                    lets one of them export at a time (ADR-0094).
//
// The shared application owns route order, including optional `/rpc/*` and `/healthz` routes.
//
// Run it: `bun src/node/server.ts` (see `zerops.yaml` → `run.start`).

import { createBunHandler } from '@fabrika/app/bun'
import { createIamApp } from '../app'
import { AuditExporter, runAuditExport, sleep } from '../audit-export/exporter'
import { AuditExportRepository } from '../repositories/audit-export'
import { auditSinkOf } from './audit-export/config'
import { createRuntime, type Runtime } from './runtime'

/** Build the server's fetch handler for an assembled runtime. Exported so a test can drive it directly. */
export function createFetchHandler(runtime: Runtime): (request: Request) => Promise<Response> {
	const app = createIamApp({
		rpcKey: runtime.config.rpcKey,
		proxyKey: runtime.config.proxyKey,
		// An application on Zerops has no IAM binding; its membership operations arrive here, each with its own key.
		membershipTransport: true,
		health: true,
		// Named only where the provider says the platform proxy resolves the client itself (AWS, whose proxy trusts its
		// balancer's ranges). Behind the Zerops balancer the proxy's client address is the balancer for every client, so
		// Zerops names none: a per-client bucket would be one installation-wide bucket (`src/client-address.ts`).
		clientAddressHeader: runtime.config.clientAddressHeader,
		// `REQUEST_ID_HEADER` in `@fabrika/proxy-core`: the proxy deletes a caller's copy at ingress and injects its own.
		requestIdHeader: 'X-Request-Id',
		// The private network reaches this port too, so the headers above count only beside the proxy's secret.
		proxySecret: runtime.config.proxySecret,
	})
	return createBunHandler(app, runtime.env, { executionContext: runtime.ctx }).fetch
}

/** Serve an assembled runtime until SIGTERM or SIGINT. A composition root with its own overrides starts here. */
export function startIamServer(runtime: Runtime): void {
	const server = Bun.serve({
		port: runtime.config.port,
		// Bun closes an idle socket after 10s by default, and a handler that is still working counts as
		// idle — a slow upstream answered as an unattributable 502 instead of its own error.
		idleTimeout: 255,
		// The project's L7 balancer terminates TLS and forwards plain HTTP on the private network, so
		// this listener speaks HTTP and holds no certificates. The session cookie is still marked
		// `Secure`: the auth handler decides that from the configured public origin (`ISSUER`), not from
		// the socket, precisely because behind a terminating balancer the socket is the wrong signal.
		fetch: createFetchHandler(runtime),
		// Backstop for anything raised outside the handler. The handler already catches its own throws
		// (see `createFetchHandler`); without this, Bun's default page would answer with source lines.
		error(err: unknown): Response {
			console.error('server error:', err instanceof Error ? err.message : 'unknown error')
			return new Response('internal error', { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } })
		},
	})

	// Which surfaces are live, never the keys themselves — an operator needs to see that a missing
	// secret turned something off, which is otherwise only visible as a 404 at 3am.
	const state = (key: string): string => (key === '' ? 'disabled' : 'enabled')
	console.info(
		`iam listening on :${server.port} (env=${runtime.env.ENVIRONMENT}, rpc=${state(runtime.config.rpcKey)}, mint=${
			state(runtime.config.proxyKey)
		}, proxy-proof=${state(runtime.config.proxySecret)})`,
	)

	const exporting = startAuditExport(runtime)

	// SIGTERM is what the platform sends on redeploy/scale-down. Stop accepting, let in-flight requests
	// finish, then drain the supervised audit/auth-log writes before the pool closes.
	let stopping = false
	const stop = (signal: string): void => {
		if (stopping) {
			return
		}
		stopping = true
		console.info(`iam shutting down (${signal})`)
		void Promise.all([server.stop(false), exporting.stop()])
			.then(() => runtime.shutdown())
			.then(() => process.exit(0))
			.catch((err: unknown) => {
				console.error('shutdown failed:', err instanceof Error ? err.message : 'unknown error')
				process.exit(1)
			})
	}
	process.on('SIGTERM', () => {
		stop('SIGTERM')
	})
	process.on('SIGINT', () => {
		stop('SIGINT')
	})
}

/**
 * Record the configured sink, or none, and export to it until stopped (`src/audit-export/exporter.ts`). Every process
 * records it, so removing the sink also lifts its hold on retention. Recording it is retried until it succeeds; it never
 * stops the server.
 */
function startAuditExport(runtime: Runtime): { stop(): Promise<void> } {
	const repository = new AuditExportRepository(runtime.env.DB)
	const config = runtime.config.auditExport
	const controller = new AbortController()
	const sink = config === null ? null : auditSinkOf(config)
	const running = (async (): Promise<void> => {
		for (let attempt = 1; !controller.signal.aborted; attempt++) {
			try {
				await repository.configure(sink?.identity ?? null)
				break
			} catch (err) {
				console.error(`audit export: recording the sink failed (attempt ${attempt}):`, err instanceof Error ? err.message : 'unknown error')
				await sleep(Math.min(5_000 * 2 ** (attempt - 1), 300_000), controller.signal)
			}
		}
		if (sink === null || controller.signal.aborted) return
		console.info(`iam audit export to ${sink.identity}`)
		const exporter = new AuditExporter({ repository, sink, holder: crypto.randomUUID() })
		await runAuditExport({ exporter, signal: controller.signal })
	})()
	return {
		async stop(): Promise<void> {
			controller.abort()
			await running
		},
	}
}

async function main(): Promise<void> {
	startIamServer(await createRuntime())
}

if (import.meta.main) {
	// Never log the error object: configuration errors can quote a connection string.
	main().catch((err: unknown) => {
		console.error('iam failed to start:', err instanceof Error ? err.message : 'unknown error')
		process.exit(1)
	})
}
