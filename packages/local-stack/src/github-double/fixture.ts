import { decodeZeropsSourceCredentialBundleV2, ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX } from '@fabrika/provider-zerops'
import { createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { LOCAL_SOURCE_CONNECTIONS } from '../source-connection-fixture'
import type { RepositoryFile } from './tarball'

const NOTES_CONNECTION = LOCAL_SOURCE_CONNECTIONS[0]
if (NOTES_CONNECTION === undefined) throw new Error('the local source connection fixture is empty')

/** The notes app as a private repository of the first keyed connection's installation owner. */
export const LOCAL_NOTES_REPOSITORY = {
	owner: NOTES_CONNECTION.owner,
	name: 'fabrika-example-zerops',
	defaultBranch: 'main',
	commitSha: '0123456789abcdef0123456789abcdef01234567',
	/** `examples/zerops-app` is the complete root tree of the standalone notes repository (see its `zerops.yaml`). */
	root: resolve(import.meta.dir, '..', '..', '..', '..', 'examples', 'zerops-app'),
	/** The smoke registers the cheap tier, whose repository carries this file as its root `zerops.yaml` (see its header). */
	descriptorFile: 'zerops.shared-postgres.yaml',
}

/** The root `zerops.yaml` of the notes repository the double serves. */
export function notesRepositoryDescriptor(): string {
	return readFileSync(join(LOCAL_NOTES_REPOSITORY.root, LOCAL_NOTES_REPOSITORY.descriptorFile), 'utf8')
}

/** The cheap-tier notes repository: the example tree with the shared-Postgres descriptor at its root. */
export async function readNotesRepositoryFiles(): Promise<RepositoryFile[]> {
	const descriptor = new TextEncoder().encode(notesRepositoryDescriptor())
	return (await readRepositoryFiles(LOCAL_NOTES_REPOSITORY.root)).map((file) => file.path === 'zerops.yaml' ? { ...file, contents: descriptor } : file)
}

export interface GitHubDoubleInstallation {
	readonly id: number
	readonly owner: string
}

/** What the double knows about one GitHub App: the public half of its key and where it is installed. */
export interface GitHubDoubleAppRecord {
	readonly appId: string
	/** Base64 SPKI DER. */
	readonly publicKey: string
	readonly installations: readonly GitHubDoubleInstallation[]
}

/** Derive the double's App registry from the keyed source credentials, so both halves share one key pair. */
export function githubDoubleApps(sourceEnv: Readonly<Record<string, string>>): GitHubDoubleAppRecord[] {
	const apps = new Map<string, { publicKey: string; installations: GitHubDoubleInstallation[] }>()
	for (const [name, value] of Object.entries(sourceEnv)) {
		if (!name.startsWith(ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX)) continue
		const bundle = decodeZeropsSourceCredentialBundleV2(value)
		const connection = LOCAL_SOURCE_CONNECTIONS.find((candidate) => candidate.connectionId === bundle.connectionId)
		if (connection === undefined || connection.githubAppId !== bundle.githubAppId) {
			throw new Error('the local source credentials do not match the connection fixture')
		}
		const publicKey = createPublicKey(bundle.privateKeyPem).export({ type: 'spki', format: 'der' }).toString('base64')
		const existing = apps.get(bundle.githubAppId)
		if (existing !== undefined && existing.publicKey !== publicKey) {
			throw new Error('one local GitHub App has two keys')
		}
		const app = existing ?? { publicKey, installations: [] }
		app.installations.push({ id: connection.installationId, owner: connection.owner })
		apps.set(bundle.githubAppId, app)
	}
	return [...apps].map(([appId, app]) => ({ appId, publicKey: app.publicKey, installations: app.installations }))
}

export function parseGitHubDoubleApps(value: unknown): GitHubDoubleAppRecord[] {
	if (!Array.isArray(value)) throw new Error('the GitHub double App registry must be an array')
	return value.map((entry) => {
		const appId = field(entry, 'appId')
		const publicKey = field(entry, 'publicKey')
		const installations = field(entry, 'installations')
		if (typeof appId !== 'string' || !/^[1-9][0-9]*$/.test(appId) || typeof publicKey !== 'string' || !Array.isArray(installations)) {
			throw new Error('the GitHub double App registry is invalid')
		}
		return {
			appId,
			publicKey,
			installations: installations.map((installation) => {
				const id = field(installation, 'id')
				const owner = field(installation, 'owner')
				if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof owner !== 'string' || owner === '') {
					throw new Error('the GitHub double App registry is invalid')
				}
				return { id, owner }
			}),
		}
	})
}

/** Read a repository tree from disk, leaving out what its own `.gitignore` keeps out of Git. */
export async function readRepositoryFiles(root: string): Promise<RepositoryFile[]> {
	const ignored = parseGitignore(await readFile(join(root, '.gitignore'), 'utf8'))
	const files: RepositoryFile[] = []
	const walk = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) {
				if (!ignored.directories.has(entry.name)) await walk(path)
				continue
			}
			if (!entry.isFile() || ignored.names.has(entry.name) || ignored.suffixes.some((suffix) => entry.name.endsWith(suffix))) continue
			files.push({
				path: relative(root, path),
				contents: new Uint8Array(await readFile(path)),
				executable: ((await stat(path)).mode & 0o111) !== 0,
			})
		}
	}
	await walk(root)
	return files
}

interface IgnoreRules {
	readonly directories: ReadonlySet<string>
	readonly names: ReadonlySet<string>
	readonly suffixes: readonly string[]
}

/** Only the three pattern shapes the fixture's `.gitignore` uses; anything else is refused, not guessed. */
function parseGitignore(source: string): IgnoreRules {
	const directories = new Set<string>()
	const names = new Set<string>()
	const suffixes: string[] = []
	for (const line of source.split('\n').map((candidate) => candidate.trim())) {
		if (line === '' || line.startsWith('#')) continue
		if (/^[\w.-]+\/$/.test(line)) directories.add(line.slice(0, -1))
		else if (/^\*\.[\w.-]+$/.test(line)) suffixes.push(line.slice(1))
		else if (/^[\w.-]+$/.test(line)) names.add(line)
		else throw new Error(`unsupported .gitignore pattern in the repository fixture: ${line}`)
	}
	return { directories, names, suffixes }
}

function field(value: unknown, key: string): unknown {
	return typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined
}
