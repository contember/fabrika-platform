// What a page that shows an answer may be told of (ADR-0106): the query that made it says what it read and with which
// capability, and the policy says which topics tell of those rows. Everything here is decided from the reads themselves;
// `live.reads` adds what `ctx.sql` and the views read, and gives no topic the caller's capability would not.

import type { RelationSources } from './authority'
import type { CapabilityGrant, ContainerGrant } from './capability'
import type { Session } from './database'
import { type LiveGap, liveReach, type LiveStanding, referenceReach } from './live-reach'
import { standingOf, type StandingQuestion, standingQuestion } from './live-standing'
import { modelOf, type TableModels } from './policy'

/** The most nodes one answer has looked up, all that its reader reaches among them: whoever reaches more looks by the clock. */
export const LIVE_NODES = 500

/** One read of a site: a table, and what it was read by; `null` where no capability bounds the rows. */
export interface SiteRead {
	readonly table: string
	readonly grant: CapabilityGrant | null
	/** By a statement of the site's own, which `ctx.sql.scope` bounds: which of those rows it shows, only the site can say. */
	readonly statement: boolean
}

/** What a site tells of its reads while it makes them. */
export interface ReadLog {
	/** A capability the site reaches data by, whether it reads with it or not. */
	held(grant: CapabilityGrant): void
	read(table: string, grant: CapabilityGrant | null, statement?: boolean): void
}

export interface LiveQuestion {
	readonly principal: string
	/** Epoch milliseconds before the first read. What ended since then the answer may still show, and it is over with that. */
	readonly at: number
	readonly external: boolean
	/** Whether the caller holds an action in the whole of a node by a grant of IAM. */
	readonly holds: (action: string, dimension: string, value: string) => boolean
	readonly held: readonly CapabilityGrant[]
	readonly reads: readonly SiteRead[]
	/** `live.reads`: a table by its name, or what is shown of it as `<table>.published`; `null` where the query does not say. */
	readonly declared: readonly string[] | null
	/** `ctx.live.nodes`: what the query read lies in these nodes alone. */
	readonly inside: readonly ContainerGrant[]
}

export interface LiveAnswer {
	readonly topics: readonly string[]
	/** The tables whose changes may go untold, and why; none, and the topics tell of every change that could change the answer. */
	readonly gaps: readonly { readonly table: string; readonly gap: LiveGap | 'too_many_nodes' }[]
	/** When the soonest relation the answer rests on ends by itself, in epoch milliseconds. */
	readonly endsAt: number | null
}

const PUBLISHED = '.published'

/** Whether `name` may stand in `live.reads`: a table, or `<table>.published` of one that declares what it shows. */
export function isLiveRead(models: TableModels, name: string): boolean {
	const model = modelOf(models, tableOf(name))
	return model !== undefined && (!name.endsWith(PUBLISHED) || model.live?.published !== undefined)
}

const tableOf = (name: string): string => name.endsWith(PUBLISHED) ? name.slice(0, -PUBLISHED.length) : name

/** `session` is opened only if the database has something to say: where the caller's relations reach, where a node lies. */
export async function liveAnswer(
	models: TableModels,
	relations: RelationSources,
	question: LiveQuestion,
	session: () => Promise<Session>,
): Promise<LiveAnswer> {
	const { principal, at, external, holds, held, reads, declared, inside } = question
	/**
	 * What the query says it read replaces what nobody could tell from the read itself: of a table that it names, and of a
	 * view, of which nobody but the query says what tables it reads.
	 */
	const known = declared === null ? reads : reads.filter(({ table, grant, statement }) => {
		const model = modelOf(models, table)
		if (statement && declared.includes(`${table}${PUBLISHED}`)) return false
		if (model === undefined || model.view) return false
		return grant !== null || model.scope.mode === 'reference' || !declared.some((name) => tableOf(name) === table)
	})
	const used = new Set([...known.flatMap(({ grant }) => grant ?? []), ...(declared === null ? [] : held)])
	const standing = await standingAt(
		models,
		relations,
		{
			principal,
			// Whoever loses the right to ask loses the answer, read with it or not.
			relations: [...used, ...held].flatMap((grant) => standingQuestion(grant).relations),
			grants: [...[...used].flatMap((grant) => standingQuestion(grant).grants), ...inside],
		},
		session,
		new Date(at),
	)
	if (standing === null) return { topics: [], gaps: [{ table: '*', gap: 'too_many_nodes' }], endsAt: null }
	const topics = new Set<string>()
	const gaps = new Map<string, { readonly table: string; readonly gap: LiveGap }>()
	const add = (table: string, reach: { readonly topics: readonly string[]; readonly gaps: readonly LiveGap[] }): void => {
		for (const topic of reach.topics) topics.add(topic)
		for (const gap of reach.gaps) gaps.set(`${table} ${gap}`, { table, gap })
	}
	for (const { table, grant } of known) {
		const model = modelOf(models, table)
		if (model !== undefined) {
			add(table, grant === null ? referenceReach(model) : liveReach(relations, model, grant, standing, { inside, external, holds }))
		}
	}
	for (const name of new Set(declared ?? [])) {
		const model = modelOf(models, tableOf(name))
		if (model === undefined) continue
		const published = name.endsWith(PUBLISHED)
		if (!published && model.scope.mode === 'reference') {
			add(name, referenceReach(model))
			continue
		}
		const by = held.length === 0 ? [null] : held
		const reached = by.map((grant) => liveReach(relations, model, grant, standing, { published, inside, external, holds }))
		// Of several capabilities, one that does not read the table at all is not the one it was read by.
		const reading = reached.filter(({ gaps }) => !gaps.includes('unread'))
		for (const reach of reading.length === 0 ? reached : reading) add(name, reach)
	}
	return { topics: [...topics], gaps: [...gaps.values()], endsAt: standing.endsAt }
}

async function standingAt(
	models: TableModels,
	relations: RelationSources,
	question: StandingQuestion,
	session: () => Promise<Session>,
	now: Date,
): Promise<LiveStanding & { readonly endsAt: number | null } | null> {
	const asked = question.relations.length > 0 || question.grants.some(({ values }) => values.length > 0)
	return asked ? await standingOf(models, relations, await session(), question, now, LIVE_NODES) : { relations: {}, nodes: {}, endsAt: null }
}
