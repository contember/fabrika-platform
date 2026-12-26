// A relay in the conservative access diff (ADR-0100): its mount, its rows, its workload's actions, its egress, its
// steps and the token issuers it trusts are each shown, and a stored classification that names a relay's PUT row reads
// back without its method.

import { compileContract, defineApp } from '@fabrika/app/contract'
import { changeCategories } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { tables } from '../../../app/src/__tests__/kit-fixture/src/db/tables'
import { vocabulary } from '../../../app/src/__tests__/kit-fixture/src/vocabulary'
import { classifyAccess as classifyWithFacts, snapshotDeviations } from '../approval/diff'
import { parseClassification } from '../approval/publish'
import type { AccessSnapshot } from '../approval/snapshot'
import { snapshotSurface } from '../approval/surface'
import { classifyAccess } from './helpers/access'

const app = defineApp(vocabulary, tables)

const Bearer = z.strictObject({ token: z.string() })
const Grant = z.strictObject({ allowed: z.boolean() })
const WiderBearer = z.strictObject({ token: z.string(), path: z.optional(z.string()) })
const Forwarded = z.strictObject({ status: z.int() })

/** What a relay's first step answers: the session's context, or a refusal. */
const Session = { tenant: z.string(), resources: z.array(z.strictObject({ id: z.uuid(), name: z.string() })).max(200) }
const Refused = z.strictObject({ ok: z.literal(false) })
const Opened = z.union([z.strictObject({ ok: z.literal(true), context: z.strictObject(Session) }), Refused])
const OpenedVerified = z.union([
	z.strictObject({ ok: z.literal(true), context: z.strictObject({ ...Session, verifiedIds: z.array(z.uuid()) }) }),
	Refused,
])

type Method = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'
type Action = 'crm.read' | 'crm.write'

interface RelayShape {
	readonly methods?: readonly [Method, ...Method[]]
	readonly actions?: readonly [Action, ...Action[]]
	readonly egress?: readonly `https://${string}`[]
	readonly maxBytes?: number
	readonly timeoutMs?: number
	readonly authorizeMs?: number
	readonly widerInput?: boolean
	readonly record?: boolean
	readonly issuers?: Readonly<Record<string, Issuer>>
}

interface Issuer {
	readonly issuer: `https://${string}`
	readonly jwks: `https://${string}`
	readonly algorithms?: readonly ('ES256' | 'RS256')[]
	readonly maxAgeMs?: number
	readonly keysUnavailable?: 'refuse'
}

const CI: Issuer = { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks' }

const answer = async (): Promise<Response> => new Response(null, { status: 204 })

const ok = app.group({ callers: ['human'] }, (r) => ({
	ping: r.query({ output: Grant, access: { action: 'crm.read', app: true } }).handle(() => ({ allowed: true })),
}))

/** `site` adds a public SPA at the root, which answers any `GET` path no other endpoint reserves. */
function snapshot(shape: RelayShape | null, { site = false }: { readonly site?: boolean } = {}): AccessSnapshot {
	if (shape === null) {
		const contract = site
			? app.contract((c) => ({ api: c.rpc('/api', { ok }), site: c.spa('/', { dir: 'dist/site', access: { public: true } }) }))
			: app.contract((c) => ({ api: c.rpc('/api', { ok }) }))
		return { version: 1, contract: compileContract(contract, tables), migrations: [], checker: '0.0.0' }
	}
	const authorize = shape.widerInput === true
		? app.step({ input: WiderBearer, output: Grant, limits: { timeoutMs: shape.authorizeMs ?? 10_000 } }).handle(() => ({ allowed: true }))
		: app.step({ input: Bearer, output: Grant, limits: { timeoutMs: shape.authorizeMs ?? 10_000 } }).handle(() => ({ allowed: true }))
	const record = app.step({ input: Forwarded, output: Grant }).handle(() => ({ allowed: true }))
	const options = {
		methods: shape.methods ?? ['GET', 'PUT'],
		actions: shape.actions ?? ['crm.read'],
		limits: { maxBytes: shape.maxBytes ?? 1024 * 1024, timeoutMs: shape.timeoutMs ?? 60_000 },
		...(shape.egress === undefined ? {} : { egress: shape.egress }),
		...(shape.issuers === undefined ? {} : { issuers: shape.issuers }),
	}
	const upstream = shape.record === true
		? app.relay('/upstream', { ...options, steps: { authorize, record } }).handle(answer)
		: app.relay('/upstream', { ...options, steps: { authorize } }).handle(answer)
	const contract = site
		? app.contract((c) => ({ api: c.rpc('/api', { ok }), upstream, site: c.spa('/', { dir: 'dist/site', access: { public: true } }) }))
		: app.contract((c) => ({ api: c.rpc('/api', { ok }), upstream }))
	return { version: 1, contract: compileContract(contract, tables), migrations: [], checker: '0.0.0' }
}

/** The relay's mount as an RPC group instead: `get` for signed-in people, and a public procedure `relay` with `crm.read`. */
function groupSnapshot(): AccessSnapshot {
	const upstream = app.group({ callers: ['human'] }, (r) => ({
		get: r.query({ output: Grant, access: { action: 'crm.read', app: true } }).handle(() => ({ allowed: true })),
		relay: r.mutation({ output: Grant, access: { public: true }, actions: ['crm.read'] }).handle(() => ({ allowed: true })),
	}))
	const contract = app.contract((c) => ({ api: c.rpc('/api', { ok }), upstream: c.rpc('/upstream', upstream) }))
	return { version: 1, contract: compileContract(contract, tables), migrations: [], checker: '0.0.0' }
}

/** A relay whose step `open` answers a union, with or without the context field `verifiedIds`. */
function sessionSnapshot(verified: boolean): AccessSnapshot {
	const refuse = () => ({ ok: false as const })
	const open = verified
		? app.step({ input: Bearer, output: OpenedVerified }).handle(refuse)
		: app.step({ input: Bearer, output: Opened }).handle(refuse)
	const gateway = app.relay('/gateway', { methods: ['GET'], actions: ['crm.read'], steps: { open } }).handle(answer)
	const contract = app.contract((c) => ({ api: c.rpc('/api', { ok }), gateway }))
	return { version: 1, contract: compileContract(contract, tables), migrations: [], checker: '0.0.0' }
}

describe('a relay in the approval diff', () => {
	test('a new relay shows its mount, each method its row for anyone, its workload actions and its egress, closer where anyone calls', () => {
		const { changes } = classifyAccess(snapshot(null), snapshot({ egress: ['https://api.example.com'] }))
		expect(changes).toEqual(expect.arrayContaining([
			{
				effect: 'widens',
				review: 'closer',
				line:
					"New endpoint `upstream.get` (GET /upstream/*) for anonymous relay requests, admitting a body of any media type of at most 1048576 bytes and the caller's own Authorization header",
			},
			{
				effect: 'widens',
				review: 'closer',
				line:
					"New endpoint `upstream.put` (PUT /upstream/*) for anonymous relay requests, admitting a body of any media type of at most 1048576 bytes and the caller's own Authorization header",
			},
			{
				effect: 'widens',
				line:
					'New relay mount `upstream`, serving GET and PUT below `/upstream` with a handler that runs outside any transaction for at most 60 s and reaches the data only through its step `authorize` (at most 10 s)',
			},
			{ effect: 'widens', review: 'closer', line: 'Relay `upstream` runs as its own workload with `crm.read`, for anyone who calls it' },
			{ effect: 'widens', review: 'closer', line: 'Relay `upstream` calls https://api.example.com' },
		]))
	})

	test('a removed relay narrows: its routes are denied and its workload loses its actions', () => {
		const { outcome, changes } = classifyAccess(snapshot({ egress: ['https://api.example.com'] }), snapshot(null))
		expect(outcome).toBe('no-widening')
		expect(changes).toEqual(expect.arrayContaining([
			{ effect: 'narrows', line: 'Mount `upstream` is removed: GET /upstream/* and PUT /upstream/* are denied' },
			{ effect: 'narrows', line: 'Relay `upstream` no longer runs with `crm.read`' },
			{ effect: 'narrows', line: 'Relay `upstream` no longer calls https://api.example.com' },
			{ effect: 'neutral', line: 'Reserved prefix `/upstream` is removed; no endpoint declared outside it answers its paths' },
		]))
	})

	test('a removed relay widens when an endpoint declared outside its prefix now answers its paths', () => {
		expect(classifyAccess(snapshot({}, { site: true }), snapshot(null, { site: true })).changes).toEqual(expect.arrayContaining([
			{ effect: 'widens', line: 'Reserved prefix `/upstream` is removed' },
		]))
	})

	test('a method added is a new row and a mount line; one removed narrows both', () => {
		const added = classifyAccess(snapshot({}), snapshot({ methods: ['GET', 'PUT', 'DELETE'] })).changes
		expect(added).toEqual(expect.arrayContaining([
			expect.objectContaining({
				effect: 'widens',
				review: 'closer',
				line: expect.stringContaining('New endpoint `upstream.delete` (DELETE /upstream/*)'),
			}),
			{ effect: 'widens', line: 'Relay `upstream` serves `DELETE`' },
		]))
		const removed = classifyAccess(snapshot({}), snapshot({ methods: ['GET'] })).changes
		expect(removed).toEqual(expect.arrayContaining([
			{ effect: 'narrows', line: 'Endpoint `upstream.put` (PUT /upstream/*) is removed; its paths are denied' },
			{ effect: 'narrows', line: 'Relay `upstream` no longer serves `PUT`' },
		]))
	})

	test('a larger body widens on every row, a longer handler time on the mount, and the reverse narrows', () => {
		expect(classifyAccess(snapshot({}), snapshot({ maxBytes: 64 * 1024 * 1024, timeoutMs: 120_000 })).changes).toEqual([
			{ effect: 'widens', line: 'Endpoint `upstream.get` body limit changes from 1048576 bytes to 67108864 bytes' },
			{ effect: 'widens', line: 'Endpoint `upstream.put` body limit changes from 1048576 bytes to 67108864 bytes' },
			{ effect: 'widens', line: 'Relay `upstream` time limit changes from 60 s to 120 s' },
		])
		expect(classifyAccess(snapshot({ timeoutMs: 120_000 }), snapshot({})).changes).toEqual([
			{ effect: 'narrows', line: 'Relay `upstream` time limit changes from 120 s to 60 s' },
		])
	})

	test('an action or an origin the relay gains widens with closer review', () => {
		expect(classifyAccess(snapshot({}), snapshot({ actions: ['crm.read', 'crm.write'], egress: ['https://api.example.com'] })).changes)
			.toEqual([
				{ effect: 'widens', review: 'closer', line: 'Relay `upstream` runs as its own workload with `crm.write`, for anyone who calls it' },
				{ effect: 'widens', review: 'closer', line: 'Relay `upstream` calls https://api.example.com' },
			])
	})

	test('a step added widens and one removed narrows; a wider input or a longer time limit of a step widens', () => {
		expect(classifyAccess(snapshot({}), snapshot({ record: true })).changes).toEqual([
			{ effect: 'widens', line: 'Relay `upstream` gains step `record`, which reaches the data under its actions for at most 10 s' },
		])
		expect(classifyAccess(snapshot({ record: true }), snapshot({})).changes).toEqual([
			{ effect: 'narrows', line: 'Relay `upstream` no longer has step `record`' },
		])
		expect(classifyAccess(snapshot({}), snapshot({ widerInput: true, authorizeMs: 20_000 })).changes).toEqual([
			{ effect: 'widens', line: 'Relay `upstream` step `authorize` input gains field `path`' },
			{ effect: 'widens', line: 'Relay `upstream` step `authorize` time limit changes from 10 s to 20 s' },
		])
	})

	test('a field removed or added deep in a union a step answers is named, and both widen', () => {
		expect(classifyAccess(sessionSnapshot(true), sessionSnapshot(false)).changes).toEqual([
			{
				effect: 'widens',
				line: 'Relay `gateway` step `open` output `(ok: true).context` loses field `verifiedIds` (any change inside a union counts as widening)',
			},
		])
		expect(classifyAccess(sessionSnapshot(false), sessionSnapshot(true)).changes).toEqual([
			{ effect: 'widens', line: 'Relay `gateway` step `open` output `(ok: true).context` gains field `verifiedIds`' },
		])
	})

	test('a row id that survives as a relay row becomes public with closer review', () => {
		const { changes } = classifyWithFacts(groupSnapshot(), snapshot({ methods: ['GET'] }))
		const opened = changes.find((change) => change.rule === 'endpoint.public')
		expect(opened).toMatchObject({
			effect: 'widens',
			review: 'closer',
			reason: 'anyone-calls',
			line: 'Endpoint `upstream.get` becomes public: anyone calls it without signing in',
		})
		expect(opened === undefined ? [] : changeCategories(opened)).toEqual(['anyone-calls', 'public'])
	})

	test('a mount that becomes a relay, or stops being one, says what it serves and what no longer runs', () => {
		const toRelay = classifyAccess(groupSnapshot(), snapshot({ methods: ['GET'] })).changes
		expect(toRelay).toEqual(expect.arrayContaining([
			{ effect: 'narrows', line: 'Mount `upstream` is no longer a rpc mount' },
			{ effect: 'widens', line: expect.stringContaining('Mount `upstream` becomes a relay mount, serving GET below `/upstream`') },
		]))
		const fromRelay = classifyAccess(snapshot({ methods: ['GET'] }), groupSnapshot()).changes
		expect(fromRelay).toEqual(expect.arrayContaining([
			{ effect: 'narrows', line: 'Mount `upstream` is no longer a relay: its handler and its step `authorize` no longer run' },
			{ effect: 'widens', line: 'Mount `upstream` becomes a rpc mount' },
		]))
	})

	test("a stored classification names a relay's PUT row without its method, which a Control before relays could not read", () => {
		const classified = classifyWithFacts(snapshot(null), snapshot({}))
		expect(classified.changes.find((change) => change.subject?.name === 'upstream.get')?.subject)
			.toEqual({ kind: 'endpoint', name: 'upstream.get', method: 'GET', path: '/upstream/*' })
		const put = classified.changes.find((change) => change.subject?.name === 'upstream.put')
		expect(put?.subject).toEqual({ kind: 'endpoint', name: 'upstream.put', path: '/upstream/*' })
		const stored = parseClassification(JSON.stringify({
			outcome: classified.outcome,
			changes: classified.changes,
			candidateDigest: `sha256:${'a'.repeat(64)}`,
			baselineDigest: `sha256:${'b'.repeat(64)}`,
			baselineRunId: null,
			protected: false,
		}))
		expect(stored.changes).toEqual(classified.changes)
	})

	test('a new relay with an issuer shows what it trusts of it, closer where anyone calls', () => {
		const { changes } = classifyAccess(snapshot(null), snapshot({ issuers: { ci: CI } }))
		expect(changes).toEqual(expect.arrayContaining([
			{
				effect: 'widens',
				review: 'closer',
				line:
					'Relay `upstream` accepts tokens of issuer `ci`: `iss` https://token.ci.example, keys from https://token.ci.example/.well-known/jwks, signed with RS256, issued at most 600 s before use',
			},
		]))
	})

	test('an issuer added widens with closer review, as anyone holding its token calls; one removed narrows', () => {
		const added = classifyWithFacts(snapshot({}), snapshot({ issuers: { ci: CI } }))
		expect(added.outcome).not.toBe('no-widening')
		expect(added.changes).toEqual([
			expect.objectContaining({
				effect: 'widens',
				review: 'closer',
				reason: 'anyone-calls',
				rule: 'mount.relay-issuer',
				subject: { kind: 'mount', name: 'upstream' },
				line:
					'Relay `upstream` accepts tokens of issuer `ci`: `iss` https://token.ci.example, keys from https://token.ci.example/.well-known/jwks, signed with RS256, issued at most 600 s before use',
			}),
		])
		const [line] = added.changes
		expect(line === undefined ? [] : changeCategories(line)).toEqual(['anyone-calls'])
		const removed = classifyAccess(snapshot({ issuers: { ci: CI } }), snapshot({}))
		expect(removed.outcome).toBe('no-widening')
		expect(removed.changes).toEqual([{ effect: 'narrows', line: 'Relay `upstream` no longer accepts tokens of issuer `ci`' }])
	})

	test("an issuer's iss, key set or algorithms changed widens with closer review, each on its line", () => {
		const changed = classifyAccess(
			snapshot({ issuers: { ci: CI } }),
			snapshot({ issuers: { ci: { issuer: 'https://token.other.example', jwks: 'https://keys.other.example/jwks', algorithms: ['ES256', 'RS256'] } } }),
		)
		expect(changed.changes).toEqual([
			{
				effect: 'widens',
				review: 'closer',
				line: 'Relay `upstream` issuer `ci` `iss` changes from https://token.ci.example to https://token.other.example',
			},
			{
				effect: 'widens',
				review: 'closer',
				line: 'Relay `upstream` issuer `ci` key set changes from https://token.ci.example/.well-known/jwks to https://keys.other.example/jwks',
			},
			{ effect: 'widens', review: 'closer', line: 'Relay `upstream` issuer `ci` algorithms changes from RS256 to ES256 and RS256' },
		])
		expect(classifyAccess(snapshot({ issuers: { ci: CI } }), snapshot({ issuers: { ci: { ...CI, algorithms: ['RS256'] } } })).changes).toEqual([])
	})

	test("an issuer's oldest token widens when it grows and narrows when it shrinks", () => {
		expect(classifyAccess(snapshot({ issuers: { ci: CI } }), snapshot({ issuers: { ci: { ...CI, maxAgeMs: 3_600_000 } } })).changes).toEqual([
			{ effect: 'widens', line: 'Relay `upstream` issuer `ci` oldest token changes from 600 s to 3600 s' },
		])
		expect(classifyAccess(snapshot({ issuers: { ci: { ...CI, maxAgeMs: 3_600_000 } } }), snapshot({ issuers: { ci: CI } })).changes).toEqual([
			{ effect: 'narrows', line: 'Relay `upstream` issuer `ci` oldest token changes from 3600 s to 600 s' },
		])
	})

	const REFUSING: Issuer = { ...CI, keysUnavailable: 'refuse' }

	test("an issuer's keysUnavailable: 'refuse' added narrows", () => {
		const added = classifyWithFacts(snapshot({ issuers: { ci: CI } }), snapshot({ issuers: { ci: REFUSING } }))
		expect(added.outcome).toBe('no-widening')
		expect(added.changes).toEqual([
			expect.objectContaining({
				effect: 'narrows',
				rule: 'mount.relay-issuer',
				line: 'Relay `upstream` issuer `ci` refuses tokens once its stored key set is older than an hour and cannot be refreshed',
			}),
		])
	})

	test("an issuer's keysUnavailable: 'refuse' removed widens: keys over an hour old verify again for up to 24 h more", () => {
		const removed = classifyWithFacts(snapshot({ issuers: { ci: REFUSING } }), snapshot({ issuers: { ci: CI } }))
		expect(removed.outcome).not.toBe('no-widening')
		expect(removed.changes).toEqual([
			expect.objectContaining({
				effect: 'widens',
				rule: 'mount.relay-issuer',
				line:
					'Relay `upstream` issuer `ci` accepts tokens on its stored keys for up to 24 h more once they are older than an hour and cannot be refreshed',
			}),
		])
	})

	test("a new issuer that declares keysUnavailable: 'refuse' names it in what it trusts", () => {
		const { changes } = classifyAccess(snapshot({}), snapshot({ issuers: { ci: REFUSING } }))
		expect(changes).toEqual([
			{
				effect: 'widens',
				review: 'closer',
				line:
					'Relay `upstream` accepts tokens of issuer `ci`: `iss` https://token.ci.example, keys from https://token.ci.example/.well-known/jwks, signed with RS256, issued at most 600 s before use, refused once its stored key set is older than an hour and cannot be refreshed',
			},
		])
	})

	test('a mount that becomes a relay with an issuer shows the issuer too', () => {
		expect(classifyAccess(groupSnapshot(), snapshot({ methods: ['GET'], issuers: { ci: CI } })).changes).toEqual(expect.arrayContaining([
			expect.objectContaining({ effect: 'widens', review: 'closer', line: expect.stringContaining('Relay `upstream` accepts tokens of issuer `ci`') }),
		]))
	})

	test('a stored classification with issuer lines reads back unchanged, in the reasons a Control before issuers reads', () => {
		const classified = classifyWithFacts(snapshot({}), snapshot({ issuers: { ci: CI } }))
		const stored = parseClassification(JSON.stringify({
			outcome: classified.outcome,
			changes: classified.changes,
			candidateDigest: `sha256:${'a'.repeat(64)}`,
			baselineDigest: `sha256:${'b'.repeat(64)}`,
			baselineRunId: null,
			protected: false,
		}))
		expect(stored.changes).toEqual(classified.changes)
	})

	test("the surface lists each row for anyone with its body and its handler's time, and the relay steps off no road", () => {
		const surface = snapshotSurface(snapshot({ egress: ['https://api.example.com'] })).filter((row) => row.id.startsWith('upstream.'))
		expect(surface.map((row) => [row.method, row.reach, row.notes])).toEqual([
			['GET', 'anyone', [
				"admits a body of any media type of at most 1048576 bytes and the caller's own Authorization header",
				'runs at most 60 s outside any transaction, below `/upstream`',
			]],
			['PUT', 'anyone', [
				"admits a body of any media type of at most 1048576 bytes and the caller's own Authorization header",
				'runs at most 60 s outside any transaction, below `/upstream`',
			]],
		])
		expect(snapshotDeviations(snapshot({ egress: ['https://api.example.com'] }))).toEqual([])
	})
})
