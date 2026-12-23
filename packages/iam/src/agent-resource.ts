// An application environment as an OAuth resource of the agent client, and the scope an agent grant holds
// (ADR-0090 §1–§2). Kept apart from `oauth.ts` so the device start, the device page, the grant's ceiling and the
// exchange read the same rules from one place.

import {
	type AgentGrantScope,
	type AgentScope,
	type AgentScopeMode,
	DEFAULT_AGENT_SCOPE_MODE,
	isOAuthResourceUri,
	parseAgentGrantScope,
} from '@fabrika/auth-core'
import type { AgentWriteGate } from '@fabrika/iam-contract'
import { normalizeOrigin } from './origin'
import { reachesCrossAppAuthority } from './resolve'
import type { Services } from './services'

/** An application environment an agent grant names: its `<app>@<env>` id and its origin, the resource. */
export interface ApplicationResource {
	readonly app: string
	readonly resource: string
}

/**
 * The application environment whose origin `uri` is, or null. The resource is an origin with no path, registered as a
 * return origin by exactly one id, whose reconciled schema admits the caller `agent`. A platform audience is never
 * one: its tokens carry cross-app authority.
 */
export async function applicationResource(services: Services, uri: string): Promise<ApplicationResource | null> {
	if (!isOAuthResourceUri(uri) || normalizeOrigin(uri) !== uri) return null
	const apps = await services.repositories.handoff.appsForReturnOrigin(uri)
	const [app] = apps
	if (app === undefined || apps.length !== 1 || reachesCrossAppAuthority(services.config, app)) return null
	return await services.repositories.appSchema.admitsAgent(app) ? { app, resource: uri } : null
}

/** What a device start asks for: no token is the default `read`, and tokens `parseAgentGrantScope` does not know are null. */
export function requestedAgentGrant(tokens: readonly string[]): AgentGrantScope | null {
	if (tokens.length === 0) return { scope: { mode: DEFAULT_AGENT_SCOPE_MODE, within: null }, actions: null }
	return parseAgentGrantScope(tokens)
}

/** Whether the environment's approved contract declares every action a requested grant is cut to. */
export async function agentActionsDeclared(services: Services, app: string, actions: readonly string[] | null): Promise<boolean> {
	if (actions === null) return true
	const declared = new Set((await services.repositories.appSchema.listAppActions(app)).map((row) => row.action))
	return actions.every((action) => declared.has(action))
}

/** Whether the environment's schema declares the dimension a narrowed scope names; an unnarrowed scope names none. */
export async function agentScopeDeclared(services: Services, app: string, scope: AgentScope): Promise<boolean> {
	return scope.within === null || await services.repositories.appSchema.getScope(app, scope.within.type) !== null
}

/** The environment's mirrored `agent-write` gate (ADR-0090 §5): `refuse` until Control has written one. */
export function agentWriteGate(services: Services, app: string): Promise<AgentWriteGate> {
	return services.repositories.grantRequests.agentWriteGate(app)
}

/**
 * Whether an environment whose `agent-write` gate is `gate` serves an agent grant of `mode` (ADR-0090 §5). `read` is
 * served everywhere; `write` where the gate is `open`, and where it is `passkey` only when a passkey confirmed the
 * grant's approval on the device page. Read at the approval and at every exchange, so a gate that tightens ends a
 * `write` grant at its next exchange.
 */
export function agentModeServed(mode: AgentScopeMode, gate: AgentWriteGate, passkeyConfirmed: boolean): boolean {
	return mode === 'read' || gate === 'open' || (gate === 'passkey' && passkeyConfirmed)
}

/** Whether approving an agent grant of `mode` where the gate is `gate` takes a passkey confirmation on the device page. */
export function agentModeTakesPasskey(mode: AgentScopeMode, gate: AgentWriteGate): boolean {
	return mode === 'write' && gate === 'passkey'
}

/**
 * The scopes a person may approve for `requested`, widest first: the request, or `read` for `write`, with the same
 * narrowing, and only modes the environment serves; under a `passkey` gate, `write` only for a person who holds a
 * passkey to confirm it with. Never wider than the request, and the narrowing never changes.
 */
export function approvableAgentScopes(requested: AgentScope, gate: AgentWriteGate, holdsPasskey: boolean): AgentScope[] {
	const modes: AgentScopeMode[] = requested.mode === 'write' ? ['write', 'read'] : ['read']
	return modes.filter((mode) => agentModeServed(mode, gate, holdsPasskey)).map((mode) => ({ mode, within: requested.within }))
}
