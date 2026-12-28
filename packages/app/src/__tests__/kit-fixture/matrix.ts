// The staged kit's types, pinned: the access form → `ctx.db` mapping of the API matrix, the declared off-road fields,
// exact handled endpoints and the contract the kit composes. Part of the package typecheck; `kit-types.test.ts`
// compiles this directory again and expects no diagnostic.

import type { AttachmentProcedure, createClient, download, DownloadedFile, fetchFile } from '@fabrika/app/client'
import type {
	AnyContract,
	AnyMount,
	App,
	Declared,
	Endpoint,
	EndpointContext,
	ExportContext,
	JobKitContext,
	KitTypes,
	LiveAnswerContext,
	LiveContext,
	LiveOf,
	LiveOfGroup,
	NotificationText,
	NotifyAbout,
	NotifyContext,
	NotifyOf,
	RelayContext,
	RelayStepContext,
	RelayTokenVerdict,
	RelayVerifyOptions,
	SqlTag,
	Unavailable,
	WebhookKitContext,
} from '@fabrika/app/contract'
import type {
	AppCapability,
	ConnectResult,
	DirectoryMember,
	HandlerInput,
	LinkIssuing,
	Member,
	MemberDirectory,
	MemberLookup,
	MemberManagement,
	Ref,
	TerminalIdentification,
	Within,
} from '@fabrika/app/implement'
import type { DbIndex, ReadOnlyUnscoped, ScopeTarget, Tables } from '@fabrika/db/tables'
import type { contract } from './fabrika.contract'
import type { app } from './src/app-kit'
import type { DB } from './src/db/schema.generated'
import type { tables } from './src/db/tables'
import type { deals } from './src/deals/endpoints'
import type { gate, upstream } from './src/relay'
import type { ById, CopyDeal, Deal, OrgInput } from './src/schemas'

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

type K = typeof app extends App<infer Kit extends KitTypes> ? Kit : never
type None = Declared<never, never, never, never>
type Returned<F> = F extends (...args: never[]) => Promise<infer R> ? R : never
type Context<Kind extends 'query' | 'mutation', Acc, D extends Declared<'read' | 'write', unknown, readonly string[], string> = None> =
	EndpointContext<K, 'human', Kind, Acc, D>

type DealRow = {
	id: string
	company_id: string
	org_id: string
	title: string
	stage: 'lead' | 'proposal' | 'won' | 'lost'
	created_by: string
	version: number
}
type Flat<T> = { [P in keyof T]: T[P] }
/** The tables a handle reaches: every other table is an `Unavailable` that names the form that reaches it. */
type Reached<H> = { [P in keyof H]: H[P] extends Unavailable<string> ? never : P }[keyof H]
type DealRowWithMargin = DealRow & { margin: number | null }

type OnQuery = Context<'query', { readonly action: 'crm.read'; readonly on: 'deal'; readonly from: 'id' }>
type OnMutation = Context<'mutation', { readonly action: 'deals.write'; readonly on: 'deal'; readonly from: 'id' }>
type InMutation = Context<'mutation', { readonly action: 'crm.write'; readonly in: 'org'; readonly from: 'orgId' }>
type OverQuery = Context<'query', { readonly action: 'crm.read'; readonly over: 'org' }>
type OverCompany = Context<'query', { readonly action: 'crm.read'; readonly over: 'company' }>
type MemberQuery = Context<'query', { readonly member: true }>
type Creates = Context<'mutation', { readonly action: 'orgs.create'; readonly creates: 'org' }>
type Manages = Context<'mutation', { readonly action: 'members.manage'; readonly in: 'org'; readonly from: 'orgId' }>
type OffRoad = Context<
	'query',
	{ readonly action: 'crm.read'; readonly in: 'org'; readonly from: 'orgId' },
	Declared<'read', { readonly companies: 'read' }, readonly ['catalog'], never>
>
type Issues = Context<
	'mutation',
	{ readonly action: 'deals.share'; readonly on: 'deal'; readonly from: 'id' },
	Declared<never, never, never, 'shared'>
>
type Several = Context<
	'mutation',
	{
		readonly capabilities: {
			readonly deal: { readonly action: 'crm.read'; readonly on: 'deal'; readonly from: 'id' }
			readonly orgs: { readonly action: 'deals.write'; readonly over: 'org' }
		}
	}
>
type OnMutationAccess = { readonly action: 'deals.write'; readonly on: 'deal'; readonly from: 'id' }
type OverQueryAccess = { readonly action: 'crm.read'; readonly over: 'org' }
type CopyAccess = {
	readonly capabilities: {
		readonly deal: { readonly action: 'crm.read'; readonly on: 'deal'; readonly from: 'id' }
		readonly into: { readonly action: 'deals.write'; readonly in: 'company'; readonly from: 'companyId' }
		readonly orgs: { readonly action: 'deals.write'; readonly over: 'org' }
	}
}
/** An access object that leaked its type: `JSON.parse` answers the compiler's untyped value. */
type UntypedAccess = ReturnType<typeof JSON.parse>
/** A capability typed as a union of its forms: its `from`, where it has one, is still removed. */
type EitherAccess = {
	readonly capabilities: {
		readonly deal: { readonly action: 'crm.read'; readonly over: 'org' } | { readonly action: 'crm.read'; readonly on: 'deal'; readonly from: 'id' }
		readonly into: { readonly action: 'deals.write'; readonly in: 'company'; readonly from: 'companyId' }
	}
}
/** A capabilities access widened to its declared constraint: each capability may name any string field. */
type WidenedAccess = {
	readonly capabilities: {
		readonly [name: string]: { readonly action: 'crm.read'; readonly on: 'deal'; readonly from: 'id' | 'companyId' | 'title' }
	}
}
type ListedAccess = {
	readonly capabilities: {
		readonly orgs: { readonly action: 'crm.read'; readonly over: 'org' }
		readonly companies: { readonly action: 'crm.read'; readonly over: 'company' }
	}
}

/** The API matrix: what each access form puts on `ctx` and `ctx.db`, and what it refuses with a message. */
export type Matrix = [
	// on, query: the target's row without a column of another read action; its child tables; no write, no lock.
	Expect<Equal<OnQuery['target'], Ref<'deal', 'crm.read'>>>,
	Expect<Equal<Flat<Returned<OnQuery['db']['target']['get']>>, DealRow>>,
	Expect<
		Equal<
			OnQuery['db']['target']['getForUpdate'],
			Unavailable<'getForUpdate locks the row, so it runs only in a mutation: declare the endpoint with r.mutation'>
		>
	>,
	Expect<Equal<OnQuery['db']['target']['update'], Unavailable<'update writes, so it runs only in a mutation: declare the endpoint with r.mutation'>>>,
	Expect<Equal<Returned<OnQuery['db']['target']['deal_activities']['get']>['body'], string>>,
	Expect<
		Equal<
			OnQuery['db']['target']['deal_activities']['insert'],
			Unavailable<'insert writes, so it runs only in a mutation: declare the endpoint with r.mutation'>
		>
	>,
	// on, mutation: the capability's own action reads its column; a precondition read under a lock; writes by action.
	Expect<Equal<Flat<Returned<OnMutation['db']['target']['get']>>, Flat<DealRowWithMargin>>>,
	Expect<Equal<Flat<Returned<OnMutation['db']['target']['getForUpdate']>>, Flat<DealRowWithMargin>>>,
	Expect<Equal<Parameters<OnMutation['db']['target']['update']>[1], { readonly expectVersion: number }>>,
	Expect<Equal<Returned<OnMutation['db']['target']['update']>, { readonly id: string; readonly version: number }>>,
	Expect<
		Equal<OnMutation['db']['target']['remove'], Unavailable<"delete on deals needs the action 'crm.delete', and this endpoint holds 'deals.write'">>
	>,
	Expect<Equal<Returned<OnMutation['db']['target']['deal_activities']['insert']>, { readonly id: string }>>,
	// in: the container's row for an action its table names, and inserts into the tables it contains.
	Expect<
		Equal<
			InMutation['db']['target']['get'],
			Unavailable<"orgs does not name the action 'crm.write': read it from an endpoint whose action orgs names, or declare unscoped">
		>
	>,
	Expect<Equal<Parameters<InMutation['db']['target']['companies']['insert']>[0], { name: string }>>,
	Expect<Equal<InMutation['db']['target']['update'], Unavailable<'update acts on one object: declare access with on'>>>,
	// over: keyset lists, counts and aggregates of every table whose chain holds the dimension; no single target.
	Expect<Equal<Returned<OverQuery['db']['within']['companies']['list']>['items'][number]['name'], string>>,
	Expect<Equal<Reached<OverQuery['db']['within']>, 'orgs' | 'companies' | 'deals' | 'deal_activities'>>,
	Expect<Equal<OverQuery['within'], Within<'org', 'crm.read'>>>,
	// A contained dimension's own table is listed under over of that dimension: a company's own row by its key.
	Expect<Equal<Reached<OverCompany['db']['within']>, 'companies' | 'deals' | 'deal_activities'>>,
	Expect<Equal<Returned<OverCompany['db']['within']['companies']['list']>['items'][number]['name'], string>>,
	// A table the form does not reach names itself, the form, and the form that reaches it.
	Expect<Equal<OverCompany['db']['within']['orgs'], Unavailable<"orgs is not under over: 'company' (it lies in org): declare over: 'org'">>>,
	Expect<Equal<OverQuery['db']['within']['countries'], Unavailable<'countries is a reference table: read it through ctx.db.reference.countries'>>>,
	Expect<Equal<Returned<OverCompany['db']['within']['deal_activities']['list']>['items'][number]['body'], string>>,
	Expect<
		Equal<
			OverQuery['target'],
			Unavailable<'an over endpoint holds ctx.within, the scopes it may list in: declare access with on or in for ctx.target'>
		>
	>,
	// member: no application data, only the reference tables.
	Expect<Equal<MemberQuery['db']['target'], Unavailable<'a member endpoint reaches no application data: declare access with on, in or over'>>>,
	Expect<Equal<Flat<Returned<MemberQuery['db']['reference']['countries']['list']>['items'][number]>, { code: string; name: string }>>,
	// creates: the new scope, its own row by the table's insert action, then in-style inserts into it.
	Expect<Equal<Creates['created'], Ref<'org', 'orgs.create'>>>,
	Expect<Equal<Parameters<Creates['db']['created']['orgs']['insert']>[0], { name: string }>>,
	Expect<Equal<Returned<Creates['db']['created']['orgs']['insert']>, { readonly id: string; readonly version: number }>>,
	Expect<
		Equal<
			InMutation['db']['target']['orgs']['insert'],
			Unavailable<"insert on orgs needs the action 'orgs.create', and this endpoint holds 'crm.write'">
		>
	>,
	Expect<Equal<OnMutation['db']['target']['orgs'], Unavailable<"orgs is not under on: 'deal' (it lies in org): declare access on or in: 'org'">>>,
	Expect<
		Equal<
			InMutation['db']['target']['deals'],
			Unavailable<"deals is not under in: 'org' (it lies in company): declare access in: 'company' or on: 'deal'">
		>
	>,
	Expect<
		Equal<
			InMutation['db']['target']['deal_activities'],
			Unavailable<"deal_activities is not under in: 'org' (it is a child of deals): declare access on: 'deal'">
		>
	>,
	Expect<
		Equal<
			Creates['db']['created']['companies']['insert'],
			Unavailable<"insert on companies needs the action 'crm.write', and this endpoint holds 'orgs.create'">
		>
	>,
	// ctx.members: management where the action manages the dimension's members; elsewhere on, in or below the dimension
	// the directory of the nearest one that declares members, listed only with its members.list action.
	Expect<Equal<Manages['members'], MemberManagement<'org', 'members.manage', 'starter' | 'viewer' | 'owner'>>>,
	Expect<Equal<OffRoad['members'], MemberDirectory>>,
	Expect<Equal<Returned<OffRoad['members']['list']>, readonly DirectoryMember[]>>,
	Expect<Equal<Returned<OffRoad['members']['get']>, Member | null>>,
	Expect<Equal<InMutation['members']['get'], MemberLookup['get']>>,
	Expect<Equal<InMutation['members']['list'], Unavailable<"listing the members of org needs the action 'crm.read'; get(principalId) checks one">>>,
	// A deal lies in a company in an org: its endpoints read the org's directory.
	Expect<Equal<OnQuery['members'], MemberDirectory>>,
	Expect<Equal<Returned<OnMutation['members']['get']>, Member | null>>,
	Expect<Equal<OnMutation['members']['list'], Unavailable<"listing the members of org needs the action 'crm.read'; get(principalId) checks one">>>,
]

type Unscoped = Context<
	'mutation',
	{ readonly member: true },
	Declared<never, { readonly companies: 'write'; readonly deals: 'write' }, never, never>
>

type ReadsReference = Context<'query', { readonly member: true }, Declared<never, { readonly countries: 'read' }, never, never>>

/** The declared off-road fields: each handle exists only where the site declares it, in the declared mode. */
export type OffRoadFields = [
	// An unscoped insert has no capability to stamp containment from, so it takes the containment columns.
	Expect<Equal<Parameters<Unscoped['db']['unscoped']['companies']['insert']>[0], { name: string; org_id: string }>>,
	Expect<
		Equal<
			Parameters<Unscoped['db']['unscoped']['deals']['insert']>[0],
			{ title: string; stage: 'lead' | 'proposal' | 'won' | 'lost'; margin?: number | null; company_id: string; org_id: string }
		>
	>,
	Expect<Equal<OffRoad['sql'], SqlTag<K['index'], 'read'>>>,
	Expect<Equal<OnQuery['sql'], Unavailable<"ctx.sql needs a declaration: add sql: 'read' (or 'write' on a mutation) to this site">>>,
	Expect<Equal<Returned<OffRoad['db']['unscoped']['companies']['get']>['org_id'], string>>,
	Expect<
		Equal<
			OffRoad['db']['unscoped']['companies']['insert'],
			Unavailable<"companies is declared unscoped: 'read', so insert needs unscoped: { companies: 'write' }">
		>
	>,
	Expect<Equal<OffRoad['db']['unscoped']['deals'], Unavailable<"deals is outside this site's scope: declare unscoped: { deals: 'read' } on it">>>,
	Expect<Equal<OnQuery['db']['unscoped'], Unavailable<"this site declares no unscoped table: add unscoped: { <table>: 'read' } to its declaration">>>,
	// No site writes a reference table: a declaration of 'write' is refused at its key, and 'read' stands.
	Expect<
		Equal<
			ReadOnlyUnscoped<K['index'], { readonly countries: 'write'; readonly deals: 'write' }>,
			{
				readonly countries: Unavailable<
					"countries is a reference table, which no site writes: its rows come from a migration, so declare unscoped: { countries: 'read' }"
				>
			}
		>
	>,
	// A mode that may be 'write', a union or an optional one, is refused too; an optional 'read' stands.
	Expect<Equal<keyof ReadOnlyUnscoped<K['index'], { readonly countries: 'read' | 'write' }>, 'countries'>>,
	Expect<Equal<keyof ReadOnlyUnscoped<K['index'], { readonly countries?: 'read' | 'write' }>, 'countries'>>,
	Expect<Equal<ReadOnlyUnscoped<K['index'], { readonly countries: 'read' }>, unknown>>,
	Expect<Equal<ReadOnlyUnscoped<K['index'], { readonly countries?: 'read' }>, unknown>>,
	// A reference table has no key: unscoped, it is listed, never read by one.
	Expect<
		Equal<ReadsReference['db']['unscoped']['countries']['get'], Unavailable<'countries is a reference table, which has no key: read it with list'>>
	>,
	Expect<Equal<Returned<ReadsReference['db']['unscoped']['countries']['list']>['items'][number]['code'], string>>,
	Expect<
		Equal<
			Returned<OffRoad['connect']['catalog']['get']>,
			ConnectResult<{ sku: string; name: string; price: number; tags: ('new' | 'sale')[]; note?: string | undefined } | null>
		>
	>,
	Expect<Equal<OnQuery['connect'], Unavailable<"declare connect: ['<connector>'] on this endpoint to call another application">>>,
	Expect<Equal<Issues['links'], LinkIssuing<'deal', 'deals.share', 'shared'>>>,
	Expect<Equal<OnQuery['links'], Unavailable<"declare issues: '<link mount>' on this endpoint to issue its share links">>>,
	// ctx.terminals exists only where the vocabulary declares a terminal.
	Expect<Equal<OnQuery['terminals'], Unavailable<"the application declares no terminal: terminal: { identify: '/identify' } in the vocabulary">>>,
	Expect<Equal<EndpointContext<TerminalKit, 'human', 'query', OnDeal, None>['terminals'], TerminalIdentification>>,
]

/** The fixture's kit with a terminal declared: what `defineVocabulary({ …, terminal: { identify } })` computes. */
type TerminalKit = Omit<K, 'terminal'> & { readonly terminal: true }

/** The fixture's kit with notifications declared: what `defineVocabulary({ …, notifications: true })` computes. */
type NotifyingKit = Omit<K, 'notifications'> & { readonly notifications: true }
type Admits<T> = T extends NotifyAbout<NotifyingKit> ? true : false

/** ctx.notify: a writing site's, in a vocabulary that declares notifications; `about` names one object, or the application. */
export type Notify = [
	Expect<Equal<NotifyOf<K, 'query'>['notify'], Unavailable<'a query writes nothing, so it notifies no one: notify from a mutation'>>>,
	Expect<
		Equal<NotifyOf<K, 'mutation'>['notify'], Unavailable<'the vocabulary declares no notifications: add notifications: true to defineVocabulary'>>
	>,
	Expect<Equal<NotifyOf<NotifyingKit, 'query'>['notify'], Unavailable<'a query writes nothing, so it notifies no one: notify from a mutation'>>>,
	Expect<Equal<Parameters<NotifyOf<NotifyingKit, 'mutation'>['notify']>, [string, NotificationText, NotifyAbout<NotifyingKit>]>>,
	Expect<Equal<Admits<{ readonly action: 'crm.read'; readonly on: { readonly deal: string } }>, true>>,
	Expect<Equal<Admits<{ readonly action: 'crm.read'; readonly app: true }>, true>>,
	Expect<Equal<Admits<{ readonly action: 'orders.read'; readonly app: true }>, false>>,
	Expect<Equal<Admits<{ readonly action: 'crm.read'; readonly on: { readonly order: string } }>, false>>,
	Expect<Equal<Admits<{ readonly action: 'crm.read' }>, false>>,
	Expect<Equal<NotificationText['path'], `/${string}`>>,
	// A job notifies inside its transaction; a webhook delivery is one.
	Expect<Equal<JobCtx['notify'], Unavailable<'a job notifies inside ctx.transaction((tx) => …), as tx.notify'>>>,
	Expect<
		Equal<Parameters<Parameters<JobCtx['transaction']>[0]>[0]['notify'], NotifyContext<K>['notify']>
	>,
	Expect<Equal<HookCtx['notify'], Unavailable<'the vocabulary declares no notifications: add notifications: true to defineVocabulary'>>>,
	// An export only reads, whatever the vocabulary declares.
	Expect<Equal<ExportContext<K, OnDeal, None>['notify'], Unavailable<'an export only reads, so it notifies no one: notify from a mutation'>>>,
]
type OnDeal = { readonly action: 'crm.read'; readonly on: 'deal'; readonly from: 'id' }

/** The fixture's kit with live connections declared: what `defineVocabulary({ …, realtime: true })` computes. */
type LiveKit = Omit<K, 'realtime'> & { readonly realtime: true }

/** ctx.live: a writing site's, in a vocabulary that declares realtime. */
export type Live = [
	Expect<
		Equal<LiveOf<K, 'mutation'>['live'], Unavailable<'the vocabulary declares no live connections: add realtime: true to defineVocabulary'>>
	>,
	Expect<
		Equal<LiveOf<LiveKit, 'query'>['live'], Unavailable<'a query writes nothing, so it takes no access away: close connections from a mutation'>>
	>,
	// A group's query says how long and where its answer holds; a public one has nobody to say it to.
	Expect<Equal<LiveOfGroup<LiveKit, 'query', false>['live'], LiveAnswerContext<K['dimension']>>>,
	Expect<Equal<LiveOfGroup<LiveKit, 'query', true>, LiveOf<LiveKit, 'query'>>>,
	Expect<Equal<LiveOfGroup<LiveKit, 'mutation', false>, LiveOf<LiveKit, 'mutation'>>>,
	Expect<Equal<LiveOfGroup<K, 'query', false>, LiveContext<K>>>,
	Expect<Equal<Parameters<LiveOf<LiveKit, 'mutation'>['live']['close']>, [person: string, options?: { readonly connection: string }]>>,
	Expect<Equal<ReturnType<LiveOf<LiveKit, 'mutation'>['live']['close']>, void>>,
	Expect<Equal<JobCtx['live'], Unavailable<'a job closes live connections inside ctx.transaction((tx) => …), as tx.live.close'>>>,
	Expect<Equal<Parameters<Parameters<JobCtx['transaction']>[0]>[0]['live'], LiveContext<K>['live']>>,
	Expect<Equal<HookCtx['live'], LiveContext<K>['live']>>,
	Expect<Equal<ExportContext<K, OnDeal, None>['live'], LiveOf<K, 'query'>['live']>>,
]

/** A capability whose action type was widened holds no single action provably: it reads no column of another action. */
type Widened = ScopeTarget<K['index'], 'deal', 'crm.read' | 'deals.write', 'query', 'on'>

type JobCtx = JobKitContext<K, 'crm.read' | 'deals.write', Declared<'write', never, never, never>>
type IssuingJobCtx = JobKitContext<K, 'crm.read' | 'deals.share', Declared<never, never, never, 'shared'>>
type HookCtx = WebhookKitContext<K, 'org', 'crm.write', None>

/** Jobs read outside their fenced transaction and write inside it; a webhook delivery is one transaction. */
export type Sites = [
	Expect<Equal<Flat<Returned<Widened['get']>>, DealRow>>,
	Expect<Equal<JobCtx['sql'], Unavailable<'a job runs ctx.sql inside ctx.transaction((tx) => …), as tx.sql'>>>,
	// A job's ctx.links exists only for the mount it declares it issues.
	Expect<Equal<IssuingJobCtx['links'], LinkIssuing<'org' | 'company' | 'deal', 'crm.read' | 'deals.share', 'shared'>>>,
	Expect<Equal<JobCtx['links'], Unavailable<"declare issues: '<link mount>' on this job to issue its share links">>>,
	Expect<Equal<Parameters<Parameters<JobCtx['transaction']>[0]>[0]['sql'], SqlTag<K['index'], 'write'>>>,
	Expect<Equal<HookCtx['refs'], { readonly 'crm.write': Ref<'org', 'crm.write'> }>>,
	// A job mints an application-wide capability of a declared action; a webhook bound to a dimension holds none.
	Expect<Equal<Parameters<JobCtx['app']>[0], 'crm.read' | 'deals.write'>>,
	Expect<Equal<Parameters<JobCtx['db']['app']>[0], 'crm.read' | 'deals.write'>>,
	Expect<Equal<HookCtx['app'], Unavailable<'a webhook bound to a dimension acts on its bound value: use ctx.refs and ctx.db.on(ref)'>>>,
	// Several capabilities are held by name and bound one at a time.
	Expect<Equal<Several['capabilities'], { readonly deal: Ref<'deal', 'crm.read'>; readonly orgs: Within<'org', 'deals.write'> }>>,
	Expect<Equal<Several['target'], Unavailable<'an endpoint of several capabilities holds each in ctx.capabilities.<name>'>>>,
	// A single `on` or `in` form removes its `from` field, and so does each `on` and `in` capability of several; an `over`
	// capability reads no field, and a widened `from` removes every field it may name. The runtime freezes the input of
	// both, so it is read-only, each field with its type and optionality. A form that reads no field, or an untyped
	// one, leaves the input as parsed.
	Expect<
		Equal<HandlerInput<typeof CopyDeal, OnMutationAccess>, { readonly companyId: string; readonly title: string; readonly note?: string | undefined }>
	>,
	Expect<Equal<HandlerInput<typeof CopyDeal, CopyAccess>, { readonly title: string; readonly note?: string | undefined }>>,
	Expect<Equal<HandlerInput<typeof CopyDeal, EitherAccess>, { readonly title: string; readonly note?: string | undefined }>>,
	Expect<Equal<HandlerInput<typeof CopyDeal, WidenedAccess>, { readonly note?: string | undefined }>>,
	Expect<
		Equal<
			HandlerInput<typeof CopyDeal, ListedAccess>,
			{ readonly id: string; readonly companyId: string; readonly title: string; readonly note?: string | undefined }
		>
	>,
	Expect<Equal<HandlerInput<typeof CopyDeal, OverQueryAccess>, { id: string; companyId: string; title: string; note?: string | undefined }>>,
	Expect<Equal<HandlerInput<typeof CopyDeal, UntypedAccess>, { id: string; companyId: string; title: string; note?: string | undefined }>>,
]

type Relay = typeof upstream
type RelayCtx = RelayContext<Relay['steps']>
type StepCtx = RelayStepContext<K, 'crm.read' | 'crm.write'>
type GateIssuers = { readonly ci: { readonly issuer: 'https://token.ci.example'; readonly jwks: 'https://token.ci.example/.well-known/jwks' } }
type GateCtx = RelayContext<Relay['steps'], GateIssuers>

/**
 * A relay's handler reaches the data only through its steps, each typed by its schemas; a step acts application-wide
 * under an action, like a public procedure.
 */
export type Relays = [
	Expect<Equal<keyof RelayCtx['run'], 'authorize' | 'record'>>,
	Expect<Equal<Parameters<RelayCtx['run']['authorize']>, [{ token: string; method: string; path: string }]>>,
	Expect<Equal<Awaited<ReturnType<RelayCtx['run']['authorize']>>, { allowed: boolean; key: string | null }>>,
	Expect<Equal<RelayCtx['signal'], AbortSignal>>,
	Expect<
		Equal<RelayCtx['db'], Unavailable<'a relay handler runs outside any transaction: read and write the data in a step, ctx.run.<step>(input)'>>
	>,
	Expect<Equal<Relay['methods'], readonly ('PUT' | 'GET' | 'DELETE')[]>>,
	Expect<Equal<Relay['actions'], readonly ('crm.read' | 'crm.write')[]>>,
	Expect<Equal<Relay extends AnyMount ? true : false, true>>,
	Expect<Equal<Parameters<StepCtx['app']>[0], 'crm.read' | 'crm.write'>>,
	Expect<Equal<ReturnType<StepCtx['app']>, AppCapability<'crm.read' | 'crm.write'>>>,
	Expect<Equal<Parameters<StepCtx['db']['app']>[0], 'crm.read' | 'crm.write'>>,
	Expect<Equal<StepCtx['requestId'], string>>,
	Expect<
		Equal<
			RelayCtx['verify'],
			Unavailable<"declare the token's issuer on the relay: issuers: { <name>: { issuer: 'https://…', jwks: 'https://…' } }">
		>
	>,
	Expect<Equal<keyof GateCtx['verify'], 'ci'>>,
	Expect<Equal<Parameters<GateCtx['verify']['ci']>, [token: string, options: RelayVerifyOptions]>>,
	Expect<Equal<Awaited<ReturnType<GateCtx['verify']['ci']>>, RelayTokenVerdict>>,
	Expect<Equal<typeof gate extends AnyMount ? true : false, true>>,
]

type Get = typeof deals.endpoints.get
type Policies = typeof tables extends Tables<DB, infer P> ? P : never

/** `.handle` keeps the declaration and drops the handler; the index is the tables' once; the contract is a contract. */
export type Composition = [
	Expect<Equal<Get, Endpoint<'query', typeof ById, typeof Deal, { readonly action: 'crm.read'; readonly on: 'deal'; readonly from: 'id' }, None>>>,
	Expect<Equal<K['index'], DbIndex<DB, Policies>>>,
	// A kit whose options declare no caller has no caller row: `ctx.caller` names the declaration instead.
	Expect<Equal<K['caller'], never>>,
	Expect<Equal<typeof tables extends Tables<infer Rows, infer _Policies> ? Rows : never, DB>>,
	Expect<Equal<typeof contract extends AnyContract ? true : false, true>>,
	Expect<Equal<typeof contract.surface.api.callers, readonly ['human']>>,
	Expect<Equal<typeof contract.surface.api.procedures.deals.reopen.type, 'mutation'>>,
	Expect<Equal<keyof typeof contract.surface.api.procedures, 'deals' | 'companies' | 'ledgers'>>,
]

type Client = ReturnType<typeof createClient<typeof contract, 'api'>>

/** The SPA's client reads a kit contract like any other. */
export type ClientTypes = [
	Expect<Equal<Parameters<Client['deals']['get']>[0], { id: string }>>,
	Expect<Equal<Awaited<ReturnType<Client['deals']['reopen']>>, { id: string; version: number }>>,
	// An attachment procedure is no function: `download` takes it with the procedure's input and answers the file.
	Expect<Equal<Client['deals']['exportDeals'], AttachmentProcedure<typeof OrgInput>>>,
	Expect<Equal<Parameters<typeof download<typeof OrgInput>>[1], { orgId: string }>>,
	Expect<Equal<ReturnType<typeof download<typeof OrgInput>>, Promise<DownloadedFile>>>,
	// `fetchFile` is the same call without the page's offer to save.
	Expect<Equal<Parameters<typeof fetchFile<typeof OrgInput>>, Parameters<typeof download<typeof OrgInput>>>>,
	Expect<Equal<ReturnType<typeof fetchFile<typeof OrgInput>>, Promise<DownloadedFile>>>,
]
