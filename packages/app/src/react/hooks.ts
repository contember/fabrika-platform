// The data hooks over the typed client: `useQuery`, `useInfiniteQuery`, `useMutation`, `useAction`, `useDownload`, `useFetchFile` and
// `useInvalidate`. Each takes a client procedure (`api.deals.get`) as the typed name of the call; the answer comes back
// through the procedure's own output schema, so its type is the contract's.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { z } from 'zod/v4'
import type { AttachmentProcedure, DownloadedFile, DownloadInput, FileProcedure } from '../client/contract'
import type { Schema, SchemaOutput } from '../contract/define'
import { zodOf } from '../schema/data-schema'
import { type FabrikaError, toFabrikaError } from './errors'
import { type Fabrika, parentOf, prefixOf, useFabrika } from './provider'
import type { PagesEntry, QueryEntry } from './store'
import type { InputArgument, InvalidateTarget, PagedProcedure, PageInput, TypedProcedure } from './types'

/** Pass as the input to wait: the query sends nothing until its input is known. */
export const skip: unique symbol = Symbol('fabrika.skip')

export type QueryState<T> =
	& { readonly fetching: boolean; refetch(): Promise<void> }
	& (
		| { readonly status: 'idle'; readonly data: undefined; readonly error: null }
		| { readonly status: 'loading'; readonly data: undefined; readonly error: null }
		| { readonly status: 'success'; readonly data: T; readonly error: null }
		/** `data` keeps the last answer when a refetch failed, unless nobody is signed in any more. */
		| { readonly status: 'error'; readonly data: T | undefined; readonly error: FabrikaError }
	)

const IDLE = Object.freeze({ status: 'idle', data: undefined, error: null, fetching: false, refetch: () => Promise.resolve() } as const)

const NO_ENTRY = { subscribe: () => () => {}, snapshot: null }

/** An answer the cache holds, read back through the output schema; a value it refuses is an error, never a cast. */
function readBack<O extends Schema>(schema: O, value: unknown): { readonly ok: true; readonly data: SchemaOutput<O> } | { readonly ok: false } {
	const parsed = z.safeParse(zodOf(schema), value)
	return parsed.success ? { ok: true, data: parsed.data } : { ok: false }
}

const UNREADABLE: FabrikaError = { kind: 'other', message: 'the cached answer does not match the output schema', status: 0 }

/** Starts the entry's first load once a view shows it, and again after it failed. */
function useLoad(entry: QueryEntry | PagesEntry | null): void {
	useEffect(() => {
		if (entry !== null && entry.snapshot.status !== 'success' && !entry.snapshot.fetching) void entry.load()
	}, [entry])
}

export interface QueryOptions {
	/**
	 * While a new input's answer loads, keep the previous input's answer as `success` data, with `fetching` true: an
	 * offset list (`{ items, total }`) whose `limit` or `offset` changes keeps its rows on screen.
	 */
	readonly keepPrevious?: boolean
}

/**
 * The answer of a query, cached by procedure and input: every view of one call shares one request, and a mutation
 * that invalidates it refetches it. Pass `skip` as the input to wait for a value the input needs.
 */
export function useQuery<O extends Schema>(
	procedure: TypedProcedure<Record<never, never> | undefined, O>,
	input?: typeof skip,
): QueryState<SchemaOutput<O>>
export function useQuery<I, O extends Schema>(
	procedure: TypedProcedure<I, O>,
	input: I | typeof skip,
	options?: QueryOptions,
): QueryState<SchemaOutput<O>>
export function useQuery<I, O extends Schema>(
	procedure: TypedProcedure<I, O>,
	input?: I | typeof skip,
	options: QueryOptions = {},
): QueryState<SchemaOutput<O>> {
	const fabrika = useFabrika('useQuery')
	const target = useMemo(() => fabrika.target(procedure, 'useQuery'), [fabrika, procedure])
	if (target.node.procedure?.type === 'mutation') throw new Error(`useQuery: '${target.id}' is a mutation; use useMutation`)
	const waiting = input === skip
	const key = waiting ? null : JSON.stringify(input ?? null)
	// The entry follows the input's value, not its identity: a fresh object literal each render is the same query.
	const entry = useMemo(() => (waiting ? null : fabrika.store.query(target, input ?? undefined)), [fabrika, target, key])
	const source = entry ?? NO_ENTRY
	const snapshot = useSyncExternalStore((listener) => source.subscribe(listener), () => source.snapshot, () => source.snapshot)
	useLoad(entry)
	const refetch = useCallback(() => entry?.load() ?? Promise.resolve(), [entry])
	const state = useMemo((): QueryState<SchemaOutput<O>> => {
		if (snapshot === null) return IDLE
		const fetching = snapshot.fetching
		if (snapshot.status === 'loading') return { status: 'loading', data: undefined, error: null, fetching, refetch }
		const read = snapshot.data === undefined ? null : readBack(procedure.output, snapshot.data)
		if (read !== null && !read.ok) return { status: 'error', data: undefined, error: UNREADABLE, fetching, refetch }
		const data = read?.data
		if (snapshot.status === 'error' && snapshot.error !== null) return { status: 'error', data, error: snapshot.error, fetching, refetch }
		return data === undefined
			? { status: 'loading', data: undefined, error: null, fetching, refetch }
			: { status: 'success', data, error: null, fetching, refetch }
	}, [snapshot, procedure, refetch])
	const wipes = useSyncExternalStore((listener) => fabrika.store.onWipe(listener), () => fabrika.store.wipes, () => fabrika.store.wipes)
	const previous = useRef<{ readonly data: SchemaOutput<O>; readonly wipes: number; readonly entry: QueryEntry | null } | null>(null)
	useEffect(() => {
		if (state.status === 'success') previous.current = { data: state.data, wipes, entry }
		// The person was refused what they saw.
		else if (state.status === 'error' && state.data === undefined && (previous.current?.entry === entry || state.error.kind === 'unauthenticated')) {
			previous.current = null
		}
	}, [state, wipes, entry])
	const kept = previous.current?.wipes === wipes ? previous.current.data : undefined
	if (options.keepPrevious === true && state.status === 'loading' && kept !== undefined) {
		return { status: 'success', data: kept, error: null, fetching: true, refetch }
	}
	return state
}

export interface InfiniteQueryOptions {
	/** How many pages the first load reads: `1` (the default) or every page (`'all'`, for a picker's options). */
	readonly pages?: number | 'all'
}

export interface InfiniteQueryState<Item> {
	readonly status: 'idle' | 'loading' | 'success' | 'error'
	/** Every item of the loaded pages, in order. */
	readonly items: readonly Item[]
	readonly error: FabrikaError | null
	readonly hasMore: boolean
	readonly fetching: boolean
	readonly loadingMore: boolean
	loadMore(): Promise<void>
	refetch(): Promise<void>
	/** After a failed later page, asks for that page again; after a failed first load, loads again. */
	retry(): Promise<void>
}

/**
 * A cursor list (`{ items, next }`, input `after`): the loaded pages as one list and `loadMore` for the next page. A
 * refetch reads as many pages as are loaded again, from the first cursor.
 */
export function useInfiniteQuery<I extends { readonly after?: string } | undefined, Item>(
	procedure: PagedProcedure<I, Item>,
	input: PageInput<I> | typeof skip,
	options: InfiniteQueryOptions = {},
): InfiniteQueryState<Item> {
	const fabrika = useFabrika('useInfiniteQuery')
	const target = useMemo(() => fabrika.target(procedure, 'useInfiniteQuery'), [fabrika, procedure])
	const waiting = input === skip
	const pages = options.pages === 'all' ? Number.POSITIVE_INFINITY : Math.max(1, options.pages ?? 1)
	const key = waiting ? null : JSON.stringify(input ?? null)
	const entry = useMemo(() => (waiting ? null : fabrika.store.pages(target, input ?? undefined, pages)), [fabrika, target, key, pages])
	const source = entry ?? NO_ENTRY
	const snapshot = useSyncExternalStore((listener) => source.subscribe(listener), () => source.snapshot, () => source.snapshot)
	useLoad(entry)
	const loadMore = useCallback(() => entry?.loadMore() ?? Promise.resolve(), [entry])
	const refetch = useCallback(() => entry?.load() ?? Promise.resolve(), [entry])
	return useMemo((): InfiniteQueryState<Item> => {
		const retry = () => (snapshot !== null && snapshot.items.length > 0 && snapshot.next !== null ? loadMore() : refetch())
		if (snapshot === null) {
			return { status: 'idle', items: [], error: null, hasMore: false, fetching: false, loadingMore: false, loadMore, refetch, retry }
		}
		const read = readBack(procedure.output, { items: snapshot.items, next: snapshot.next })
		return {
			status: read.ok ? snapshot.status : 'error',
			items: read.ok ? read.data.items : [],
			error: read.ok ? snapshot.error : UNREADABLE,
			hasMore: snapshot.next !== null,
			fetching: snapshot.fetching,
			loadingMore: snapshot.loadingMore,
			loadMore,
			refetch,
			retry,
		}
	}, [snapshot, procedure, loadMore, refetch])
}

/** What `useDownload`'s `mutate` takes: the attachment procedure's input, or none. */
export type DownloadArgument<I> = DownloadInput<I>[0]

/**
 * The download of an attachment procedure (`api.reports.export`) through the provider's client of its mount, so a test
 * that hands the provider a client over the kit downloads over the kit. `mutate(input)` saves the file in a browser and
 * answers it as `data`; a refusal is the state's `error`, as for `useMutation`. It refetches nothing.
 */
export function useDownload<I>(procedure: AttachmentProcedure<I> | FileProcedure<I>): MutationState<DownloadArgument<I>, DownloadedFile> {
	const fabrika = useFabrika('useDownload')
	const run = useMemo(() => fabrika.attachment(procedure, 'useDownload'), [fabrika, procedure])
	return useRun(fabrika, run, NOTHING_AFTER)
}

/**
 * `fetchFile` of an attachment or file procedure through the provider's client of its mount: a function that answers
 * the file and saves nothing, for a screen that makes one file of several (a ZIP of exports). It keeps no state and
 * rejects with the refusal; run the whole of the work through `useAction` for the state and the error union.
 */
export function useFetchFile<I>(procedure: AttachmentProcedure<I> | FileProcedure<I>): (...input: DownloadInput<I>) => Promise<DownloadedFile> {
	const fabrika = useFabrika('useFetchFile')
	const run = useMemo(() => fabrika.attachment(procedure, 'useFetchFile', false), [fabrika, procedure])
	return useCallback((...input) => run(input[0]), [run])
}

const NOTHING_AFTER = (): Promise<void> => Promise.resolve()

export type MutationResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: FabrikaError }

export interface MutationState<I, T> {
	readonly status: 'idle' | 'pending' | 'success' | 'error'
	readonly pending: boolean
	readonly data: T | undefined
	readonly error: FabrikaError | null
	/** Runs the call; never throws: a refusal is `{ ok: false, error }` and the state's `error`. */
	mutate(input: I): Promise<MutationResult<T>>
	reset(): void
}

export interface MutationOptions<T> {
	/**
	 * What to refetch after a success or a `conflict`: procedures and groups of the client. Without it the procedure's own group
	 * (`api.deals` for `api.deals.create`); `[]` refetches nothing.
	 */
	readonly invalidates?: readonly InvalidateTarget[]
	readonly onSuccess?: (data: T) => void
}

type RunState<T> = Pick<MutationState<unknown, T>, 'status' | 'data' | 'error'>

const NOT_RUN = Object.freeze({ status: 'idle', data: undefined, error: null } as const)

const NOT_TOLD: FabrikaError = {
	kind: 'other',
	message: 'the page was emptied while the call was under way and is not known to be the same person’s, so what became of it is not told',
	status: 0,
}

/**
 * The state machine of a call a person starts: pending, then its answer or its refusal, then what it invalidates. When
 * calls overlap, only the latest one's outcome becomes the state, and `pending` holds while any of them runs. Once the
 * page is emptied, nothing shows of a call that began before until its outcome is there, and then only to the same person.
 * They get it also where the page is nobody's by then, as after their last access ended; another person never does. While
 * nobody answers whose the page is, the outcome waits.
 */
function useRun<I, T>(
	{ store, caller }: Fabrika,
	run: (input: I) => Promise<T>,
	after: () => Promise<void>,
	onSuccess?: (data: T) => void,
): MutationState<I, T> {
	const subscribe = useCallback((listener: () => void) => store.onWipe(listener), [store])
	const emptied = useSyncExternalStore(subscribe, () => store.emptied, () => store.emptied)
	// Both of the time since the page was emptied `of` times.
	const [state, setState] = useState<RunState<T> & { readonly of: number }>({ ...NOT_RUN, of: emptied })
	const [running, setRunning] = useState({ calls: 0, of: emptied })
	const latest = useRef(0)
	const mutate = useCallback(async (input: I): Promise<MutationResult<T>> => {
		const call = ++latest.current
		const of = store.emptied
		const by = caller.person.holder
		/** Which filling of the page shows the outcome: `null` for none, `undefined` where it is not told at all. */
		const shownAt = async (): Promise<number | null | undefined> => {
			if (of === store.emptied) return of
			let reaches = caller.person.reaches(by)
			while (reaches === null) {
				await caller.person.answered()
				reaches = caller.person.reaches(by)
			}
			if (reaches === 'never') return undefined
			return reaches === 'here' ? store.emptied : null
		}
		setRunning((before) => ({ calls: (before.of === of ? before.calls : 0) + 1, of }))
		setState({ status: 'pending', data: undefined, error: null, of })
		try {
			let data: T
			try {
				data = await run(input)
			} catch (refusal) {
				const error = toFabrikaError(refusal)
				// A conflict means the rows changed under the page: refetch them, so a form reseeds from the current version.
				if (error.kind === 'conflict') await after()
				const at = await shownAt()
				if (at === undefined) return { ok: false, error: NOT_TOLD }
				if (at !== null && call === latest.current) setState({ status: 'error', data: undefined, error, of: at })
				return { ok: false, error }
			}
			await after()
			const at = await shownAt()
			if (at === undefined) return { ok: false, error: NOT_TOLD }
			if (at !== null && call === latest.current) setState({ status: 'success', data, error: null, of: at })
			onSuccess?.(data)
			return { ok: true, data }
		} finally {
			setRunning((before) => before.of === of ? { calls: before.calls - 1, of } : before)
		}
	}, [store, caller, run, after, onSuccess])
	const reset = useCallback(() => {
		latest.current++
		setState({ ...NOT_RUN, of: store.emptied })
	}, [store])
	const pending = running.of === emptied && running.calls > 0
	const { status, data, error } = state.of === emptied ? state : NOT_RUN
	return { status: pending ? 'pending' : status, data, error, pending, mutate, reset }
}

/**
 * A mutation of the client: `mutate(input)` checks the input with the procedure's schema (a refused input is a
 * `validation` error and sends nothing), calls it, and after a success refetches what `invalidates` names.
 */
export function useMutation<I, O extends Schema>(
	procedure: TypedProcedure<I, O>,
	options: MutationOptions<SchemaOutput<O>> = {},
): MutationState<InputArgument<I>, SchemaOutput<O>> {
	const fabrika = useFabrika('useMutation')
	const target = useMemo(() => fabrika.target(procedure, 'useMutation'), [fabrika, procedure])
	const run = useCallback(async (input: InputArgument<I>): Promise<SchemaOutput<O>> => {
		const read = readBack(procedure.output, await target.run(input ?? undefined, fabrika.live.writing()))
		if (!read.ok) throw new Error(`'${target.id}' answered a value its output schema refuses`)
		return read.data
	}, [fabrika, procedure, target])
	const prefixes = useMemo(() => (options.invalidates === undefined ? [parentOf(target.node)] : options.invalidates.map(prefixOf)), [
		target,
		options.invalidates,
	])
	const after = useCallback(() => fabrika.store.invalidate(prefixes), [fabrika, prefixes])
	return useRun(fabrika, run, after, options.onSuccess)
}

/**
 * A call that is no client procedure yet (a file upload until the client covers file collections), with the same
 * state and error union as a mutation. It refetches only what `invalidates` names.
 */
export function useAction<I, T>(run: (input: I) => Promise<T>, options: MutationOptions<T> = {}): MutationState<I, T> {
	const fabrika = useFabrika('useAction')
	const prefixes = useMemo(() => (options.invalidates ?? []).map(prefixOf), [options.invalidates])
	const after = useCallback(() => fabrika.store.invalidate(prefixes), [fabrika, prefixes])
	return useRun(fabrika, run, after, options.onSuccess)
}

/** Refetches every shown query under the procedures or groups given, and forgets the cached rest. */
export function useInvalidate(): (...targets: readonly InvalidateTarget[]) => Promise<void> {
	const fabrika = useFabrika('useInvalidate')
	return useCallback((...targets) => fabrika.store.invalidate(targets.map(prefixOf)), [fabrika])
}
