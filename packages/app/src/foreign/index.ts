// @fabrika/app/foreign — the platform protocol for an application on another runtime framework that owns its database
// (ADR-0098 rule 7). Such a runtime serves its own requests; it calls this host to run the checks the framework's own
// runtime runs on the proxy hop (ADR-0022 rule 5), with the same code: the approved contract's digest at start, then per
// request the proxy's secret, the endpoint the proxy selected and its digest, the token IAM minted and admission. It
// takes the host from the `@fabrika/app` release its contract pins, so both digests are that release's (ADR-0062).

import {
	APP_CALLER_PREFIX,
	compileEndpointTable,
	type ContractArtifact,
	contractDigest,
	endpointDigest,
	type EndpointRow,
	type PermissionEntry,
	planEndpoint,
	rawRequestTarget,
} from '@fabrika/auth-core'
import { TokenVerifier } from '@fabrika/jwks'
import { compileContract } from '../contract/compile'
import { exportDescription } from '../contract/connect'
import type { AnyContract } from '../contract/define'
import { ContractError } from '../contract/problems'
import { jsonResponse } from '../errors'
import {
	checkContractDigest,
	frameworkErrorResponse,
	isCredentialed,
	issuerJwks,
	readFramework,
	readProxySecret,
	selectedEndpoint,
} from '../implement/hop'
import { actionCatalogOf, admitContentType, authorize, type Caller, checkEndpointDecision } from '../implement/request-checks'

/** Who called an admitted credentialed endpoint, from the token IAM minted and the proxy injected. */
export interface ForeignPrincipal {
	/** The token's subject: the person, or the calling application's key. */
	readonly sub: string
	/** The token's permissions, which the runtime turns into its own principal. */
	readonly perms: readonly PermissionEntry[]
	/** `human` for a person; `app:<id>` for a consumer of an export. */
	readonly caller: 'human' | `app:${string}`
}

/** A request the host admitted: the endpoint the proxy selected, its row, and who called it (`null` on an anonymous row). */
export interface ForeignAdmission {
	readonly endpoint: string
	readonly row: EndpointRow
	readonly principal: ForeignPrincipal | null
}

export interface ForeignHost {
	/**
	 * The admission of one request: the endpoint it is served under, or the framework's own answer, which the runtime
	 * returns unchanged (403 without the proxy's secret, 503 on a missing or disagreeing endpoint decision or when IAM's
	 * keys are unavailable, 404 for no endpoint, 401 on a missing or invalid token, 403 on a caller or permission the
	 * endpoint does not admit, 400 on a refused content type). The health endpoint is admitted without either header.
	 */
	admit(request: Request): Promise<ForeignAdmission | Response>
	/** The answer to an export's description endpoint (`exportDescription` with its digest), in the `{ result }` envelope. */
	exportDescription(name: string): Response
	/** The answer of an export procedure: its result in the `{ result }` envelope a consumer's connector reads. */
	connectorAnswer(value: unknown): Response
}

/** Everything that stops the host from starting, each a variable or the contract, never a secret's value. */
export class ForeignHostError extends Error {
	override readonly name = 'ForeignHostError'
	readonly problems: readonly string[]

	constructor(problems: readonly string[]) {
		super(`the foreign host does not start:\n- ${problems.join('\n- ')}`)
		this.problems = problems
	}
}

/**
 * The host of `contract` in the environment `env` (the process's variables): it compiles the contract, compares its
 * digest with `FABRIKA_CONTRACT_DIGEST`, and reads `FABRIKA_IAM_ISSUER`, `FABRIKA_IAM_APP_ID` and `FABRIKA_PROXY_SECRET`.
 * Throws `ForeignHostError` with every problem at once. Only a contract that declares `database: 'owned'` is hosted.
 */
export function foreignHost(contract: AnyContract, env: Readonly<Record<string, string | undefined>>): ForeignHost {
	const framework = definedVariables(env)
	const problems: string[] = []
	if (contract.vocabulary.database !== 'owned') {
		problems.push("the contract does not declare database: 'owned'; only an application that owns its database is hosted here")
	}
	const artifact = compiled(contract, problems)
	const variables = readFramework(framework, contract.vocabulary.app, problems)
	const proxySecret = readProxySecret(framework, true, problems)
	if (artifact !== null) checkContractDigest(framework, contractDigest(artifact), problems)
	if (artifact === null || problems.length > 0) throw new ForeignHostError(problems)
	const table = compileEndpointTable(artifact)
	const digests = new Map(artifact.endpoints.map((row) => [row.id, endpointDigest(artifact, row)]))
	const iam = issuerJwks(variables.issuer)
	const verification = {
		verifier: new TokenVerifier({ getJwks: () => iam.getJwks(), issuer: variables.issuer }),
		audience: variables.iamAppId,
		...actionCatalogOf(artifact),
	}
	return {
		async admit(request) {
			const plan = planEndpoint(table, request.method, rawRequestTarget(request.url).pathname)
			try {
				const candidate = plan.outcome === 'endpoint' ? { kind: plan.endpoint.kind, row: plan.endpoint } : undefined
				const { served } = selectedEndpoint(request, plan, candidate, proxySecret)
				checkEndpointDecision(served, request, digests)
				const row = served.row
				if (!isCredentialed(row)) {
					admitContentType(row, request)
					return { endpoint: row.id, row, principal: null }
				}
				return { endpoint: row.id, row, principal: principalOf(await authorize(verification, row, request)) }
			} catch (error) {
				return frameworkErrorResponse(error)
			}
		},
		exportDescription(name) {
			const description = exportDescription(artifact, name)
			if (description === null) throw new Error(`the contract declares no export '${name}'`)
			return jsonResponse({ result: description }, 200)
		},
		connectorAnswer(value) {
			return jsonResponse({ result: value }, 200)
		},
	}
}

function definedVariables(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const defined: Record<string, string> = {}
	for (const [name, value] of Object.entries(env)) {
		if (value !== undefined) defined[name] = value
	}
	return defined
}

function compiled(contract: AnyContract, problems: string[]): ContractArtifact | null {
	try {
		return compileContract(contract, {})
	} catch (error) {
		if (!(error instanceof ContractError)) throw error
		problems.push(...error.problems)
		return null
	}
}

const isAppCaller = (kind: string): kind is `app:${string}` => kind.startsWith(APP_CALLER_PREFIX)

/** An owned contract's rows admit people and export consumers only (`buildArtifact`), so `authorize` presents no other kind. */
function principalOf(caller: Caller): ForeignPrincipal {
	const kind = caller.kind
	if (kind !== 'human' && !isAppCaller(kind)) throw new Error(`an owned contract admitted a ${kind} caller`)
	return { sub: caller.subject, perms: caller.perms, caller: kind }
}
