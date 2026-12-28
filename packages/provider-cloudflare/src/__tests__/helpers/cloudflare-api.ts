import { z } from 'zod'
import type { CloudflareApiFetch } from '../../worker-secrets'

export interface FakeCloudflareAccount {
	/** The Custom Domains of the account: each hostname and the Worker it is attached to. */
	readonly customDomains?: ReadonlyArray<{ readonly hostname: string; readonly service: string }>
	/** The account's zones, by name; absent, every name asked for is a zone of the account. */
	readonly zones?: readonly string[]
	/**
	 * The Workers of the account by script name, each with the `FABRIKA_IAM_ISSUER` it carries as a plain variable (`null`
	 * for none, as a Worker outside Fabrika). Absent, the account holds no Worker the deploy names.
	 */
	readonly workers?: Readonly<Record<string, string | null>>
	/** The Workers the Workers API answers by id: each id and the script name it holds. */
	readonly workerIds?: Readonly<Record<string, string>>
	/** The account's KV namespaces by title, each key with its stored text (an oblaka state namespace keys its state by env). */
	readonly kv?: Readonly<Record<string, Readonly<Record<string, string>>>>
	/**
	 * The account's D1 databases, R2 buckets and queues; absent, it holds none. A queue lists its consumer and producer
	 * scripts; `namedConsumers` are answered under `script_name`, the field Cloudflare documents beside the `script` it returns;
	 * every consumer of a queue with `deadLetterQueue` names it as its `dead_letter_queue`.
	 */
	readonly d1?: ReadonlyArray<{ readonly uuid: string; readonly name: string }>
	readonly r2?: readonly string[]
	/** Buckets in `eu` beside one of the same name in `r2`. */
	readonly r2Twins?: readonly string[]
	/** The workflows of the account by name; absent, none. */
	readonly workflows?: readonly string[]
	/** The jurisdiction of a database, bucket, queue or workflow, by `<kind>:<name>` (a database also by its uuid); one not named is in none. */
	readonly jurisdictions?: Readonly<Record<string, string>>
	readonly queues?: ReadonlyArray<
		{
			readonly queue_name: string
			readonly consumers?: readonly string[]
			readonly namedConsumers?: readonly string[]
			readonly producers?: readonly string[]
			readonly deadLetterQueue?: string
		}
	>
	/** The most buckets the list answers on one page, whatever page size is asked for; by default the size asked for. */
	readonly r2PerPage?: number
	/** The most queues the list answers on one page, whatever page size is asked for; by default the size asked for. */
	readonly queuesPerPage?: number
	/**
	 * How many lookups by name (`/queues?name=`) answer a queue as absent before they find it. A lookup by name stands for
	 * the queue after oblaka provisioned it, so it finds any queue, listed or not; by default at once. As Cloudflare's
	 * does, a lookup that finds the queue counts every queue of the account in `result_info`, not the one it answers.
	 */
	readonly queueLookupLag?: Readonly<Record<string, number>>
	/** Extra bindings of each Worker the account holds, beside its issuer, as its settings answer them. */
	readonly workerBindings?: Readonly<Record<string, ReadonlyArray<Record<string, string>>>>
	/** The account's container applications, each with the Durable Object namespace it is linked to; absent, none. */
	readonly containers?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly namespace: string }>
	/** The account's Durable Object namespaces; absent, none. */
	readonly namespaces?: ReadonlyArray<{ readonly id: string; readonly script: string; readonly class: string }>
	/** The migration tag of each Worker the services API answers; a Worker not listed is absent (404). */
	readonly migrationTags?: Readonly<Record<string, string | null>>
	/** The id of every container application deleted, in order. */
	readonly deletedContainers?: string[]
	/** The DNS records of the account's zones. */
	readonly dnsRecords?: ReadonlyArray<{ readonly name: string; readonly type: string }>
	/**
	 * The account's Hyperdrive configs, written to by a create (POST) and a replace (PUT) as Cloudflare answers them: the
	 * origin without its password, `user` its user. Absent, none.
	 */
	readonly hyperdrive?: Array<{ id: string; name: string; caching?: { disabled?: boolean }; user?: string }>
	/** The answers leave out the origin's user, which Cloudflare's do not. */
	readonly hyperdriveHidesUser?: boolean
	/** Every Hyperdrive write: its method, the config's id (null for a create) and the JSON body sent. */
	readonly hyperdriveWrites?: Array<{ readonly method: string; readonly id: string | null; readonly body: unknown }>
	/** The token holds no Hyperdrive permission: every Hyperdrive call answers 403 with code 10000. */
	readonly hyperdriveRefused?: boolean
	/** How many of the next Hyperdrive writes (POST, PUT) fail with a 500 before any is applied. */
	readonly hyperdriveWriteFailures?: { remaining: number }
	/** The id of every Hyperdrive config deleted, in order. */
	readonly hyperdriveDeletes?: string[]
	/** The token may read Hyperdrive configs but not delete them: a DELETE answers 403 with code 10000. */
	readonly hyperdriveDeleteRefused?: boolean
	/** Every URL asked for, in order. */
	readonly seen?: string[]
	/** Every request's `authorization` header and redirect mode, in order. */
	readonly sent?: Array<{ readonly authorization: string | null; readonly redirect: RequestRedirect | undefined }>
}

/** A success with `errors` and `messages` null, as some of Cloudflare's endpoints answer; others answer empty lists. */
const answer = (result: unknown): Response => Response.json({ success: true, errors: null, messages: null, result })

/** The Workers Custom Domains list answers as Cloudflare does: `errors` and `messages` null, with `result_info`. */
const customDomainsAnswer = (result: readonly unknown[]): Response =>
	Response.json({
		result,
		success: true,
		errors: null,
		messages: null,
		result_info: { page: 1, per_page: result.length, count: result.length, total_count: result.length },
	})

/** Cloudflare's API over a fake account, answering the reads the Worker ownership and Custom Domain checks make. */
export function fakeCloudflareApi(account: FakeCloudflareAccount = {}): CloudflareApiFetch {
	const lookups = new Map<string, number>()
	return (url, init) => {
		account.seen?.push(url)
		account.sent?.push({ authorization: new Headers(init.headers).get('authorization'), redirect: init.redirect })
		const parsed = new URL(url)
		const path = parsed.pathname.replace('/client/v4', '')
		if (path.endsWith('/workers/domains')) {
			const hostname = parsed.searchParams.get('hostname')
			return Promise.resolve(customDomainsAnswer((account.customDomains ?? []).filter((domain) => domain.hostname === hostname)))
		}
		const settings = /^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/settings$/.exec(path)
		if (settings !== null) {
			const script = decodeURIComponent(settings[1] ?? '')
			const issuer = account.workers?.[script]
			if (issuer === undefined) {
				return Promise.resolve(
					Response.json({ success: false, errors: [{ code: 10007, message: 'This Worker does not exist.' }], result: null }, { status: 404 }),
				)
			}
			const bindings = [
				{ type: 'plain_text', name: 'ENVIRONMENT', text: 'prod' },
				...(issuer === null ? [] : [{ type: 'plain_text', name: 'FABRIKA_IAM_ISSUER', text: issuer }]),
				{ type: 'secret_text', name: 'FABRIKA_PROXY_SECRET' },
				...(account.workerBindings?.[script] ?? []),
			]
			return Promise.resolve(answer({ bindings, compatibility_date: '2025-05-25' }))
		}
		const byId = /^\/accounts\/[^/]+\/workers\/workers\/([^/]+)$/.exec(path)
		if (byId !== null) {
			const id = decodeURIComponent(byId[1] ?? '')
			const name = account.workerIds?.[id]
			return Promise.resolve(
				name === undefined
					? Response.json({ success: false, errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }], result: null }, {
						status: 404,
					})
					: answer({ id, name, tags: [] }),
			)
		}
		const titles = Object.keys(account.kv ?? {})
		if (/^\/accounts\/[^/]+\/storage\/kv\/namespaces$/.test(path)) {
			return Promise.resolve(answer(titles.map((title, index) => ({ id: `kv-${index}`, title }))))
		}
		const bulk = /^\/accounts\/[^/]+\/storage\/kv\/namespaces\/kv-(\d+)\/bulk\/get$/.exec(path)
		if (bulk !== null) {
			const values = account.kv?.[titles[Number(bulk[1])] ?? ''] ?? {}
			const asked = z.object({ keys: z.array(z.string()) }).parse(JSON.parse(typeof init.body === 'string' ? init.body : '{}'))
			return Promise.resolve(answer({ values: Object.fromEntries(asked.keys.map((key) => [key, values[key] ?? null])) }))
		}
		if (/^\/accounts\/[^/]+\/d1\/database$/.test(path)) {
			const name = parsed.searchParams.get('name') ?? ''
			return Promise.resolve(answer((account.d1 ?? []).filter((database) => database.name.includes(name))))
		}
		const database = /^\/accounts\/[^/]+\/d1\/database\/([^/]+)$/.exec(path)
		if (database !== null) {
			const found = (account.d1 ?? []).find((item) => item.uuid === decodeURIComponent(database[1] ?? ''))
			if (found !== undefined) {
				return Promise.resolve(
					answer({
						...found,
						jurisdiction: account.jurisdictions?.[`d1_database:${found.uuid}`] ?? account.jurisdictions?.[`d1_database:${found.name}`] ?? null,
					}),
				)
			}
		}
		const workflow = /^\/accounts\/[^/]+\/workflows\/([^/]+)$/.exec(path)
		if (workflow !== null) {
			const name = decodeURIComponent(workflow[1] ?? '')
			return Promise.resolve(
				(account.workflows ?? []).includes(name)
					? answer({ name, jurisdiction: account.jurisdictions?.[`workflow:${name}`] ?? null })
					: Response.json({ success: false, errors: [{ code: 10200, message: 'workflow.not_found' }], result: null }, { status: 404 }),
			)
		}
		// R2 answers only the buckets of the jurisdiction the header names, or those in none.
		const asked = new Headers(init.headers).get('cf-r2-jurisdiction')
		const buckets = (account.r2 ?? []).filter((name) => (account.jurisdictions?.[`r2_bucket:${name}`] ?? null) === asked)
			.concat(asked === 'eu' ? account.r2Twins ?? [] : [])
		if (/^\/accounts\/[^/]+\/r2\/buckets$/.test(path)) {
			// Paged as R2 pages it: a cursor in `result_info` until the last page, which has none.
			const contains = parsed.searchParams.get('name_contains') ?? ''
			const names = buckets.filter((name) => name.includes(contains))
			const start = Number(parsed.searchParams.get('cursor') ?? '0')
			const end = start + (account.r2PerPage ?? Number(parsed.searchParams.get('per_page') ?? '20'))
			return Promise.resolve(
				Response.json({
					success: true,
					errors: [],
					messages: [],
					result: { buckets: names.slice(start, end).map((name) => ({ name, creation_date: '2026-01-01T00:00:00Z' })) },
					result_info: { total_count: account.r2?.length ?? 0, ...(end < names.length ? { cursor: String(end), per_page: end - start } : {}) },
				}),
			)
		}
		const bucket = /^\/accounts\/[^/]+\/r2\/buckets\/([^/]+)$/.exec(path)
		if (bucket !== null) {
			const name = decodeURIComponent(bucket[1] ?? '')
			return Promise.resolve(
				buckets.includes(name)
					? answer({ name, creation_date: '2026-01-01T00:00:00Z', location: 'EEUR' })
					: Response.json({ success: false, errors: [{ code: 10006, message: 'The specified bucket does not exist.' }], result: null }, { status: 404 }),
			)
		}
		const queue = /^\/accounts\/[^/]+\/queues\/q-([^/]+)$/.exec(path)
		if (queue !== null) {
			const name = decodeURIComponent(queue[1] ?? '')
			return Promise.resolve(
				answer({ queue_id: `q-${name}`, queue_name: name, jurisdiction: account.jurisdictions?.[`queue:${name}`] ?? null }),
			)
		}
		const lookedUp = parsed.searchParams.get('name')
		if (/^\/accounts\/[^/]+\/queues$/.test(path) && lookedUp !== null) {
			const seen = (lookups.get(lookedUp) ?? 0) + 1
			lookups.set(lookedUp, seen)
			const result = seen > (account.queueLookupLag?.[lookedUp] ?? 0) ? [{ queue_id: `q-${lookedUp}`, queue_name: lookedUp }] : []
			const total_count = result.length === 0 ? 0 : new Set([...(account.queues ?? []).map((queue) => queue.queue_name), lookedUp]).size
			const result_info = { page: 1, per_page: 100, count: result.length, total_count, total_pages: Math.min(total_count, 1) }
			return Promise.resolve(Response.json({ success: true, errors: [], messages: [], result, result_info }))
		}
		if (/^\/accounts\/[^/]+\/queues$/.test(path)) {
			// Paged as Cloudflare pages it: `page` and `per_page` asked for, `result_info` answered (20 a page by default).
			const page = Number(parsed.searchParams.get('page') ?? '1')
			const asked = Number(parsed.searchParams.get('per_page') ?? '20')
			const perPage = Math.min(asked, account.queuesPerPage ?? asked)
			const queues = (account.queues ?? []).map((queue) => {
				const deadLetter = queue.deadLetterQueue === undefined ? {} : { dead_letter_queue: queue.deadLetterQueue }
				return {
					queue_id: `q-${queue.queue_name}`,
					queue_name: queue.queue_name,
					consumers: [
						...(queue.consumers ?? []).map((script) => ({ script, type: 'worker', ...deadLetter })),
						...(queue.namedConsumers ?? []).map((script_name) => ({ script_name, type: 'worker', ...deadLetter })),
					],
					producers: (queue.producers ?? []).map((script) => ({ script, type: 'worker' })),
				}
			})
			const result = queues.slice((page - 1) * perPage, page * perPage)
			const total_pages = Math.ceil(queues.length / perPage)
			return Promise.resolve(
				Response.json({
					success: true,
					errors: [],
					messages: [],
					result,
					result_info: { page, per_page: perPage, count: result.length, total_count: queues.length, total_pages },
				}),
			)
		}
		if (/^\/accounts\/[^/]+\/containers\/applications$/.test(path)) {
			const name = parsed.searchParams.get('name')
			const applications = (account.containers ?? []).filter((application) => name === null || application.name === name)
			return Promise.resolve(
				answer(
					applications.map((application) => ({ id: application.id, name: application.name, durable_objects: { namespace_id: application.namespace } })),
				),
			)
		}
		const container = /^\/accounts\/[^/]+\/containers\/applications\/([^/]+)$/.exec(path)
		if (container !== null && init.method === 'DELETE') {
			account.deletedContainers?.push(decodeURIComponent(container[1] ?? ''))
			return Promise.resolve(answer({}))
		}
		if (/^\/accounts\/[^/]+\/workers\/durable_objects\/namespaces$/.test(path)) {
			const namespaces = (account.namespaces ?? []).map((namespace) => ({ ...namespace, name: `${namespace.script}_${namespace.class}` }))
			const page = Number(parsed.searchParams.get('page') ?? '1')
			const perPage = Number(parsed.searchParams.get('per_page') ?? '20')
			const result = namespaces.slice((page - 1) * perPage, page * perPage)
			return Promise.resolve(
				Response.json({
					success: true,
					errors: [],
					messages: [],
					result,
					result_info: { page, per_page: perPage, count: result.length, total_count: namespaces.length },
				}),
			)
		}
		const service = /^\/accounts\/[^/]+\/workers\/services\/([^/]+)$/.exec(path)
		if (service !== null) {
			const tag = account.migrationTags?.[decodeURIComponent(service[1] ?? '')]
			return Promise.resolve(
				tag === undefined
					? Response.json({ success: false, errors: [{ code: 10090, message: 'This service does not exist.' }], result: null }, { status: 404 })
					: answer({ id: decodeURIComponent(service[1] ?? ''), default_environment: { environment: 'production', script: { migration_tag: tag } } }),
			)
		}
		if (/^\/accounts\/[^/]+\/hyperdrive\/configs(\/[^/]+)?$/.test(path)) return Promise.resolve(hyperdriveAnswer(account, path, init))
		if (path === '/zones') {
			const name = parsed.searchParams.get('name') ?? ''
			const held = account.zones === undefined || account.zones.includes(name)
			return Promise.resolve(answer(held ? [{ id: `zone-${name}`, name }] : []))
		}
		if (path.endsWith('/dns_records')) {
			const name = parsed.searchParams.get('name')
			return Promise.resolve(answer((account.dnsRecords ?? []).filter((record) => record.name === name)))
		}
		return Promise.resolve(Response.json({ success: false, errors: [{ code: 7003, message: 'no route' }], result: null }, { status: 404 }))
	}
}

const hyperdriveConfigSchema = z.object({
	name: z.string(),
	origin: z.object({ user: z.string() }).passthrough(),
	caching: z.object({ disabled: z.boolean().optional() }).optional(),
}).passthrough()

/** Hyperdrive's configs as the fake account holds them: list (paged), read, create and replace. */
const hyperdriveAnswer = (account: FakeCloudflareAccount, path: string, init: RequestInit): Response => {
	if (account.hyperdriveRefused === true) {
		return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }, { status: 403 })
	}
	const configs = account.hyperdrive ?? []
	const id = /\/hyperdrive\/configs\/([^/]+)$/.exec(path)?.[1] ?? null
	const shown = (config: { id: string; name: string; caching?: { disabled?: boolean }; user?: string }) => ({
		id: config.id,
		name: config.name,
		origin: {
			scheme: 'postgres',
			host: 'db.example.com',
			port: 5432,
			database: 'app',
			...(account.hyperdriveHidesUser === true ? {} : { user: config.user ?? 'run_x' }),
		},
		caching: config.caching ?? { disabled: false },
	})
	const method = init.method ?? 'GET'
	if (method === 'GET' && id === null) {
		const result = configs.map(shown)
		return Response.json({
			success: true,
			errors: [],
			messages: [],
			result,
			result_info: { page: 1, per_page: 100, count: result.length, total_count: result.length },
		})
	}
	const found = configs.find((config) => config.id === id)
	if (method === 'GET') {
		return found === undefined
			? Response.json({ success: false, errors: [{ code: 2008, message: 'not found' }], result: null }, { status: 404 })
			: answer(shown(found))
	}
	if (method === 'DELETE') {
		if (account.hyperdriveDeleteRefused === true) {
			return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }, { status: 403 })
		}
		if (found === undefined) return Response.json({ success: false, errors: [{ code: 2008, message: 'not found' }], result: null }, { status: 404 })
		configs.splice(configs.indexOf(found), 1)
		account.hyperdriveDeletes?.push(found.id)
		return answer(null)
	}
	const failures = account.hyperdriveWriteFailures
	if (failures !== undefined && failures.remaining > 0) {
		failures.remaining -= 1
		return Response.json({ success: false, errors: [{ code: 2001, message: 'internal error' }], result: null }, { status: 500 })
	}
	const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : 'null')
	account.hyperdriveWrites?.push({ method, id, body })
	const written = hyperdriveConfigSchema.parse(body)
	if (method === 'POST' && id === null) {
		const created = {
			id: `${configs.length + 1}`.padStart(32, 'a'),
			name: written.name,
			user: written.origin.user,
			...(written.caching === undefined ? {} : { caching: written.caching }),
		}
		configs.push(created)
		return answer(shown(created))
	}
	if (method === 'PUT' && found !== undefined) {
		found.name = written.name
		found.user = written.origin.user
		if (written.caching === undefined) delete found.caching
		else found.caching = written.caching
		return answer(shown(found))
	}
	return Response.json({ success: false, errors: [{ code: 7003, message: 'no route' }], result: null }, { status: 404 })
}
