// The answers of an application's SPA and link mounts: their files, the browser config, the caller document, the
// install files and the share bootstrap. They read no data and write nothing, so on Cloudflare the Worker serves them
// itself, with the checks the object runs and the same code (ADR-0065 §9); every other request goes to the object.

import {
	answersFile,
	type CompiledEndpointTable,
	type ContractArtifact,
	type CredentialedEndpoint,
	type EndpointRow,
	planEndpoint,
	rawRequestTarget,
} from '@fabrika/auth-core'
import { BROWSER_CONFIG_FILE, joinPath, PAGE_CALLER_FILE, spaPrefixRowId } from '../contract/defaults'
import { isStructuralError, jsonResponse, NotFoundError, UnauthorizedError } from '../errors'
import { namesSourceMap } from '../source-map-path'
import { bootstrapPath, bootstrapResponse, withBootstrap } from './anonymous'
import type { BrowserConfig } from './browser-config'
import { ServerFault } from './faults'
import { type HeaderPolicy, withHeaderPolicy } from './headers'
import { InstallableApp } from './installable'
import { pageCallerOf } from './principal'
import { authorize, type Caller, type CallerVerification, checkEndpointDecision } from './request-checks'

/** Serves the files of an SPA mount. The runtime adapter supplies it: Workers Assets, or the build output on disk. */
export interface SpaAssets {
	serve(mount: { readonly prefix: string; readonly dir: string }, request: Request): Promise<Response>
}

/** An endpoint whose answer is a mount's file or one the framework derives from the artifact and the environment. */
export type StaticEndpoint =
	/** A credentialed SPA mount, installable as an application under its own access (ADR-0087). */
	| {
		readonly kind: 'spa'
		readonly row: CredentialedEndpoint
		readonly prefix: string
		readonly dir: string
		readonly config: BrowserConfig
		readonly install: InstallableApp
	}
	/** An SPA mount's bare prefix (`/admin`): the proxy admitted it under the mount's access; it redirects to `/admin/`. */
	| { readonly kind: 'spa-prefix'; readonly row: EndpointRow; readonly prefix: string }
	/** An SPA anyone opens: anonymous, served without a token. */
	| { readonly kind: 'public-spa'; readonly row: EndpointRow; readonly prefix: string; readonly dir: string; readonly config: BrowserConfig }
	/** The shell of a link mount's share SPA: anonymous, and served with the fragment bootstrap. */
	| { readonly kind: 'link-spa'; readonly row: EndpointRow; readonly prefix: string; readonly dir: string }

/** What a static answer needs beside its endpoint: the token check of a credentialed mount, the files and the actions. */
export interface StaticParts {
	readonly verification: CallerVerification
	readonly assets: SpaAssets | null
	/** The contract's actions, sorted: what a caller document lists a pattern grant as. */
	readonly actions: readonly string[]
}

function isCredentialed(row: EndpointRow | undefined): row is CredentialedEndpoint {
	return row !== undefined && row.requirement !== null
}

/**
 * The static endpoints of the artifact's SPA and link mounts, by row id. An SPA mount without its browser config
 * serves nothing here; `boot` reports why.
 */
export function staticEndpoints(artifact: ContractArtifact, configs: ReadonlyMap<string, BrowserConfig>): ReadonlyMap<string, StaticEndpoint> {
	const rows = new Map(artifact.endpoints.map((row) => [row.id, row]))
	const endpoints = new Map<string, StaticEndpoint>()
	for (const [name, mount] of Object.entries(artifact.mounts)) {
		const row = rows.get(name)
		if (mount.kind === 'spa') {
			const config = configs.get(name)
			if (config !== undefined && isCredentialed(row)) {
				const install = new InstallableApp({ app: artifact.app, displayName: artifact.displayName, mount: name, prefix: mount.prefix })
				endpoints.set(name, { kind: 'spa', row, prefix: mount.prefix, dir: mount.dir, config, install })
			} else if (config !== undefined && row?.kind === 'public-spa') {
				endpoints.set(name, { kind: 'public-spa', row, prefix: mount.prefix, dir: mount.dir, config })
			}
			const bare = rows.get(spaPrefixRowId(name))
			if (bare !== undefined) {
				endpoints.set(bare.id, { kind: 'spa-prefix', row: bare, prefix: mount.prefix })
			}
		} else if (mount.kind === 'link' && row !== undefined) {
			endpoints.set(name, { kind: 'link-spa', row, prefix: mount.prefix, dir: mount.spa })
		}
	}
	return endpoints
}

/** The answer of a static endpoint the proxy's decision already matched, before the header policy. */
export async function serveStatic(served: StaticEndpoint, request: Request, parts: StaticParts): Promise<Response> {
	switch (served.kind) {
		case 'spa': {
			const caller = await authorize(parts.verification, served.row, request)
			return await spaFile(served, request, caller, served.install, parts)
		}
		case 'public-spa':
			return await spaFile(served, request, null, null, parts)
		case 'spa-prefix':
			return new Response(null, { status: 308, headers: { Location: `${served.prefix}/${new URL(request.url).search}` } })
		case 'link-spa':
			if (rawRequestTarget(request.url).pathname === bootstrapPath(served.prefix)) {
				return bootstrapResponse()
			}
			return await withBootstrap(await mountFile(served, request, parts), served.prefix)
	}
}

/**
 * An SPA mount's files, at `<prefix>/__fabrika-config.json` its browser config (`browser-config.ts`), and at
 * `<prefix>/__fabrika-me.json` the caller document of the person the mount admitted. A public mount admits no one:
 * the proxy forwards no token there, so it cannot say whether the visitor is signed in. A credentialed mount also
 * serves its web app manifest and icons, and its pages link them (`installable.ts`); a public mount is no application
 * to install.
 */
async function spaFile(
	served: { readonly prefix: string; readonly dir: string; readonly config: BrowserConfig },
	request: Request,
	caller: Caller | null,
	install: InstallableApp | null,
	parts: StaticParts,
): Promise<Response> {
	const path = rawRequestTarget(request.url).pathname
	if (path === joinPath(served.prefix, BROWSER_CONFIG_FILE)) {
		return jsonResponse(served.config, 200)
	}
	if (path === joinPath(served.prefix, PAGE_CALLER_FILE)) {
		if (caller === null || caller.principal.kind !== 'user') {
			throw new UnauthorizedError('A public page carries no caller')
		}
		return jsonResponse(pageCallerOf(caller.principal, caller.perms, parts.actions), 200)
	}
	if (install === null) {
		return await mountFile(served, request, parts)
	}
	const installable = install.file(path)
	return installable === null ? await install.page(await mountFile(served, request, parts)) : await installable
}

/**
 * A file of the mount's directory. A source map goes to Operations at build and is never served: it holds the source.
 * The check reads the path as the asset servers resolve it (`namesSourceMap`), so no spelling of one reaches them.
 */
async function mountFile(served: { readonly prefix: string; readonly dir: string }, request: Request, parts: StaticParts): Promise<Response> {
	if (namesSourceMap(rawRequestTarget(request.url).pathname)) {
		throw new NotFoundError('A source map is not served')
	}
	if (parts.assets === null) {
		throw new ServerFault('facility_unbound', 'no asset server serves the SPA')
	}
	return await parts.assets.serve({ prefix: served.prefix, dir: served.dir }, request)
}

/** Only a GET or a HEAD may be static: a static endpoint reads no body, and these carry none the object would miss. */
export function maybeStatic(request: Request): boolean {
	return request.method === 'GET' || request.method === 'HEAD'
}

/** What the Worker serves static requests with: the artifact's table and digests, its static endpoints and the policy. */
export interface StaticRuntime {
	readonly table: CompiledEndpointTable
	readonly digests: ReadonlyMap<string, string>
	readonly endpoints: ReadonlyMap<string, StaticEndpoint>
	readonly policy: HeaderPolicy
	readonly parts: StaticParts
}

/**
 * The answer of a request a static endpoint serves once every check passed, as the object's dispatch answers it; `null`
 * for any other request and for any refusal or failure, which the caller hands to the object, whose answer is canonical.
 * `failed` hears of a failure that is not a refusal of the caller (an unreachable IAM, an asset server that threw).
 */
export async function answerStatic(runtime: StaticRuntime, request: Request, failed: () => void): Promise<Response | null> {
	if (!maybeStatic(request)) {
		return null
	}
	const plan = planEndpoint(runtime.table, request.method, rawRequestTarget(request.url).pathname)
	if (plan.outcome !== 'endpoint' || answersFile(plan.endpoint) || plan.endpoint.cache !== undefined) {
		return null
	}
	const served = runtime.endpoints.get(plan.endpoint.id)
	if (served === undefined) {
		return null
	}
	try {
		checkEndpointDecision(served, request, runtime.digests)
		return withHeaderPolicy(await serveStatic(served, request, runtime.parts), runtime.policy)
	} catch (error) {
		if (!isStructuralError(error) || error.httpStatus >= 500) {
			failed()
		}
		return null
	}
}
