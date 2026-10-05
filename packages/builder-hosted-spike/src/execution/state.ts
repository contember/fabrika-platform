import { chown, lstat, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { BuilderError } from '../model'
import { type Candidate, digestSchema, environmentSchema, sha256 } from '../persistence/contracts'
import type { ExecutionHost } from './host'

const applicationPathSchema = z.string().min(1).max(250).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/).refine((path) =>
	path.split('/').every((part) => part !== '.' && part !== '..') && path.split('/').length <= 8
)
export const applicationStateSchema = z.object({
	format: z.literal(1),
	projectId: z.string().uuid(),
	kind: environmentSchema,
	revisionId: z.string().uuid(),
	createdAt: z.string().datetime(),
	files: z.array(
		z.object({
			path: applicationPathSchema,
			digest: digestSchema,
			bytes: z.number().int().nonnegative().max(20_000_000),
			base64: z.string().max(26_666_668),
		}).strict(),
	).max(1_000),
}).strict()
export type ApplicationState = z.infer<typeof applicationStateSchema>

export function validateApplicationState(value: unknown): ApplicationState {
	const snapshot = applicationStateSchema.parse(value)
	const paths = new Set(snapshot.files.map((file) => file.path))
	if (paths.size !== snapshot.files.length) throw new BuilderError('Duplicate application backup path', 400)
	let total = 0
	for (const file of snapshot.files) {
		let parent = file.path
		while (parent.includes('/')) {
			parent = parent.slice(0, parent.lastIndexOf('/'))
			if (paths.has(parent)) throw new BuilderError('Application backup file paths overlap', 400)
		}
		const bytes = Buffer.from(file.base64, 'base64')
		total += bytes.byteLength
		if (bytes.byteLength !== file.bytes || bytes.toString('base64') !== file.base64 || sha256(bytes) !== file.digest || total > 100_000_000) {
			throw new BuilderError('Application backup inventory mismatch or bound exceeded', 400)
		}
	}
	return snapshot
}

/** Stop consumers and let their leases expire first. Captures the SQLite/WAL directory after confirmed writer stop. */
export async function exportApplicationState(host: ExecutionHost, dataRoot: string, candidate: Candidate): Promise<ApplicationState> {
	await host.stop(candidate.container)
	const root = join(dataRoot, 'application-data', candidate.projectId, candidate.kind)
	const files: ApplicationState['files'] = []
	let total = 0
	let entries = 0
	async function visit(relative: string): Promise<void> {
		if (++entries > 2_000) throw new BuilderError('Application backup entry bound exceeded')
		const path = join(root, relative)
		const stat = await lstat(path)
		if (stat.isDirectory()) {
			if (relative && relative.split('/').length >= 8) throw new BuilderError('Application backup directory depth exceeded')
			for (const child of await readdir(path)) await visit(relative ? `${relative}/${child}` : child)
			return
		}
		applicationPathSchema.parse(relative)
		if (!stat.isFile() || stat.size > 20_000_000 || files.length >= 1_000 || total + stat.size > 100_000_000) {
			throw new BuilderError('Application backup file is unsafe or exceeds bound')
		}
		const bytes = new Uint8Array(await Bun.file(path).arrayBuffer())
		total += bytes.byteLength
		files.push({ path: relative, digest: sha256(bytes), bytes: bytes.byteLength, base64: Buffer.from(bytes).toString('base64') })
	}
	await visit('')
	return validateApplicationState({
		format: 1,
		projectId: candidate.projectId,
		kind: candidate.kind,
		revisionId: candidate.revisionId,
		createdAt: new Date().toISOString(),
		files,
	})
}

/** A fresh restore root has no runtime selections. This function performs no container or network operations. */
export async function restoreApplicationState(isolatedDataRoot: string, value: unknown, uid: number, gid: number): Promise<void> {
	const snapshot = validateApplicationState(value)
	z.number().int().positive().parse(uid)
	z.number().int().positive().parse(gid)
	const root = join(isolatedDataRoot, 'application-data', snapshot.projectId, snapshot.kind)
	await mkdir(join(root, '..'), { recursive: true })
	await mkdir(root, { recursive: false, mode: 0o770 })
	for (const file of snapshot.files) {
		const path = join(root, file.path)
		await mkdir(join(path, '..'), { recursive: true, mode: 0o770 })
		await Bun.write(path, Buffer.from(file.base64, 'base64'), { mode: 0o660 })
	}
	async function owner(path: string): Promise<void> {
		await chown(path, uid, gid)
		if ((await lstat(path)).isDirectory()) { for (const child of await readdir(path)) await owner(join(path, child)) }
	}
	await owner(root)
}
