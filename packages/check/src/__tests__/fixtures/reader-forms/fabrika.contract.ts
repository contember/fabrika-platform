// Every form the static reader accepts, compiled both from source and from the evaluated module by
// `differential.test.ts`, which expects the same artifact.

import { defineContract } from '@fabrika/app/contract'
import { z } from 'zod/v4'
import { ById, Deleted, Draft, Event, NewProject, NewTask, Patch, Push, Summary, Task } from './src/schemas/tasks'
import roles, { actions, READ } from './src/vocabulary'

const API = '/api'

const nightly = `0 2 * * *`

export const contract = defineContract({
	app: 'tasks',
	locale: 'cs',
	displayName: 'Úkoly',
	mail: { reset: { cs: { subject: 'Nové heslo do aplikace {{displayName}}', text: `Heslo si nastavíte zde:\n{{actionUrl}}` } } },
	dimensions: {
		project: { creator: 'maintainer', members: { manage: 'tasks.admin', list: READ }, directory: 'labels', valuesFrom: 'api.projectValues' },
		task: { in: 'project', values: [{ value: 'triage', label: 'Triage' }, { value: 'backlog' }] },
	},
	actions,
	roles,
}, (c) => ({
	api: c.rpc(API, { callers: ['human', 'machine'] }, {
		tasks: {
			get: c.query({ input: ById, output: Task, access: { action: READ, on: 'task', from: 'id' } }),
			list: c.query({ output: z.array(Summary).max(500), access: { action: 'tasks.read', over: 'project' } }),
			events: c.query({ input: ById, output: z.array(Event), access: { action: 'tasks.read', on: 'task', from: 'id' } }),
			create: c.mutation({ input: NewTask, output: ById, access: { action: 'tasks.write', in: 'project', from: 'projectId' } }),
			draft: c.mutation({ input: Draft, output: ById, access: { action: 'tasks.write', in: 'project', from: 'projectId' } }),
			patch: c.mutation({ input: Patch, output: Summary, access: { action: 'tasks.write', over: 'project' } }),
			remove: c.mutation({ input: ById, output: Deleted, access: { action: 'tasks.delete', on: 'task', from: 'id' } }),
		},
		projects: {
			create: c.mutation({ input: NewProject, output: ById, access: { action: 'projects.create', creates: 'project' } }),
		},
		me: c.query({ input: null, output: z.strictObject({ ok: z.boolean() }), access: { member: true } }),
		projectValues: c.query({
			output: z.strictObject({ values: z.array(z.strictObject({ value: z.string(), label: z.string().optional() })).max(500) }),
			access: { action: 'tasks.read', over: 'project' },
		}),
	}),
	shared: c.link('/share', {
		spa: 'dist/share',
		dimension: 'task',
		grants: ['tasks.read', 'tasks.write'],
		issuedBy: 'tasks.share',
		maxDays: 14,
		procedures: (l) => ({
			task: l.query({ output: Task, access: { action: 'tasks.read' } }),
			edit: { title: l.mutation({ input: z.strictObject({ title: z.string() }), output: ById, access: { action: 'tasks.write' } }) },
		}),
	}),
	console: c.spa('/console', { dir: 'dist/console', access: { action: 'tasks.read', over: 'project' } }),
	health: c.health('/healthz'),
	github: c.webhook('/hooks/github', {
		scheme: 'github-sha256',
		boundTo: 'project',
		actions: ['tasks.write'],
		input: Push,
		limits: { maxBytes: 524288, timeoutMs: 30000 },
	}) satisfies object,
	app: c.spa('/', { dir: 'dist/app', access: { member: true } }),
	files: {
		attachments: c.files({ types: ['image/png', 'application/pdf'], maxBytes: 10485760, scan: true }),
		feed: c.files({ types: ['application/rss+xml', 'application/atom+xml'], maxBytes: 65536, inline: true }),
	},
	jobs: {
		cleanup: c.cron(nightly, { actions: ['tasks.delete'], limits: { timeoutMs: 900000 }, retries: 1 }),
		digest: c.cron('0 7 * * 1', { actions: ['tasks.read'] }),
	},
	exports: {
		tasks: c.export({
			version: 2,
			consumers: ['billing', 'reports'],
			audience: 'any consumer user',
			procedures: { get: c.query({ input: ById, output: z.nullable(Summary), access: { action: 'tasks.read', over: 'project' } }) },
		}),
	},
	imports: {
		billing: {
			app: 'billing',
			export: 'plans',
			version: 1,
			digest: 'sha256:abc123',
			procedures: ['current'],
			usedBy: ['api.tasks.create'],
			timeoutMs: 2000,
		},
	},
	csp: {
		connectSrc: [{ origin: 'https://api.example.com', purpose: 'Status data' }],
		imgSrc: [{ origin: 'https://images.example.com', purpose: 'Avatars' }],
		frameAncestors: [{ origin: 'https://portal.example.com', purpose: 'The partner portal embeds the console' }],
		camera: { purpose: 'Scan a barcode at the desk' },
		wasm: { purpose: 'Decode the barcode' },
	},
}))
