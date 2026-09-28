import { createGitHubDouble } from './double'
import { LOCAL_NOTES_REPOSITORY, parseGitHubDoubleApps, readNotesRepositoryFiles } from './fixture'

const APPS_FILE = required('LOCAL_GITHUB_DOUBLE_APPS')

const double = await createGitHubDouble({
	apps: parseGitHubDoubleApps(await Bun.file(APPS_FILE).json()),
	repositories: [{
		owner: LOCAL_NOTES_REPOSITORY.owner,
		name: LOCAL_NOTES_REPOSITORY.name,
		defaultBranch: LOCAL_NOTES_REPOSITORY.defaultBranch,
		commitSha: LOCAL_NOTES_REPOSITORY.commitSha,
		files: await readNotesRepositoryFiles(),
	}],
})

const server = Bun.serve({ hostname: '0.0.0.0', port: 3000, fetch: (request) => double.fetch(request) })
console.info(`GitHub double listening on ${server.port}`)

const shutdown = async (): Promise<void> => {
	await server.stop(false)
	process.exit(0)
}
process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())

function required(name: string): string {
	const value = process.env[name]
	if (value === undefined || value.trim() === '') throw new Error(`${name} is required`)
	return value
}
