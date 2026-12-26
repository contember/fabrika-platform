import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { type CommandResult, type CommandSpec, defaultCloudflareCollaborators } from '../../collaborators'
import { findPostgresServer, postgresServerDirectories, THROWAWAY_POSTGRES_MAJOR } from '../../throwaway-postgres'

/** A directory under `root` that holds `initdb` and `pg_ctl` by name only, for a command runner that answers for them. */
export const stubPostgresServer = async (root: string): Promise<string> => {
	const directory = join(root, 'postgres-server')
	await mkdir(directory, { recursive: true })
	for (const program of ['initdb', 'pg_ctl']) await writeFile(join(directory, program), '')
	return directory
}

/** What a stub server's programs answer: the major the schema check asks for, and success. */
export const answerPostgresServer = (spec: Pick<CommandSpec, 'command' | 'args'>): CommandResult => ({
	exitCode: 0,
	stdout: basename(spec.command) === 'initdb' && spec.args[0] === '--version' ? `initdb (PostgreSQL) ${THROWAWAY_POSTGRES_MAJOR}.1\n` : '',
	stderr: '',
})

/** Whether a process runs. A zombie, left where no init collects orphans (a plain container), does not. */
export const isRunning = (pid: number): boolean => {
	const state = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]).stdout.toString().trim()
	return state !== '' && !state.startsWith('Z')
}

const BIN_VAR = 'FABRIKA_TEST_POSTGRES_BIN'

/**
 * A real server's directory for the suites that run one: the one `FABRIKA_TEST_POSTGRES_BIN` names, else where a build
 * finds it. Null, with what to set, where the machine has none, and for root, whom `initdb` refuses.
 */
export const realPostgresServer = async (suite: string): Promise<string | null> => {
	const named = process.env[BIN_VAR] ?? ''
	const found = process.getuid?.() === 0
		? null
		: await findPostgresServer(
			named === '' ? postgresServerDirectories() : [named],
			(command, args) => defaultCloudflareCollaborators.runCommand({ command, args: [...args], cwd: import.meta.dir }),
		)
	if (found === null && named !== '') throw new Error(`${BIN_VAR} names no PostgreSQL ${THROWAWAY_POSTGRES_MAJOR} server this user can run`)
	if (found === null) {
		console.warn(
			`${suite}: the cases on a real server skipped: as a user other than root, set ${BIN_VAR} to the directory of PostgreSQL ${THROWAWAY_POSTGRES_MAJOR}'s initdb and pg_ctl (postgresql-${THROWAWAY_POSTGRES_MAJOR} of apt.postgresql.org: /usr/lib/postgresql/${THROWAWAY_POSTGRES_MAJOR}/bin)`,
		)
	}
	return found
}
