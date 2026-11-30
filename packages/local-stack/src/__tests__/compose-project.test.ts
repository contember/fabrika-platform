import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { COMPOSE_PROJECT, composeProjectName } from '../compose'
import { COMPOSE_PROJECT_FILE, COMPOSE_PROJECT_VARIABLE, readRecordedComposeProject, refuseRenamedProject, resolveComposeProject } from '../project'

const COMPOSE_MODULE = resolve(import.meta.dir, '..', 'compose.ts')
const ROOT = '/work/fabrika-platform-wt/fix-a'

// Compose names a project's volumes `<project>_<volume>`: two checkouts that shared a project shared their databases.
describe('the local compose project', () => {
	test('each checkout gets its own project, so its own volumes', () => {
		const first = composeProjectName(ROOT)
		const second = composeProjectName('/work/fabrika-platform-wt/fix-b')
		const sameName = composeProjectName('/elsewhere/fix-a')
		expect(new Set([first, second, sameName]).size).toBe(3)
		expect(first).toStartWith('fabrika-local-fix-a-')
		expect(sameName).toStartWith('fabrika-local-fix-a-')
	})

	test('a checkout keeps its project wherever a command runs from, so down and reset reach the volumes up created', async () => {
		const child = Bun.spawn(['bun', '-e', `console.log((await import(${JSON.stringify(COMPOSE_MODULE)})).COMPOSE_PROJECT)`], {
			cwd: tmpdir(),
			stdout: 'pipe',
			stderr: 'inherit',
		})
		const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
		expect(exitCode).toBe(0)
		expect(output.trim()).toBe(COMPOSE_PROJECT)
		expect(COMPOSE_PROJECT).toBe(resolveComposeProject(process.env, readRecordedComposeProject()))
	})

	test('the name is one Compose accepts, whatever the directory is called', () => {
		for (const root of ['/work/Fabrika Platform.WT', '/work/čeština', '/', `/work/${'x'.repeat(200)}`]) {
			expect(composeProjectName(root)).toMatch(/^[a-z0-9][a-z0-9_-]*$/)
		}
	})
})

describe('a named compose project', () => {
	const withStateDir = (files: Record<string, string>, check: (dir: string) => void): void => {
		const dir = mkdtempSync(resolve(tmpdir(), 'local-project-'))
		try {
			for (const [name, text] of Object.entries(files)) writeFileSync(resolve(dir, name), text)
			check(dir)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	}

	test('is the variable, else the record, else the derived name', () => {
		expect(resolveComposeProject({ [COMPOSE_PROJECT_VARIABLE]: 'me_local' }, 'recorded', ROOT)).toBe('me_local')
		expect(resolveComposeProject({ [COMPOSE_PROJECT_VARIABLE]: '' }, 'recorded', ROOT)).toBe('recorded')
		expect(resolveComposeProject({}, undefined, ROOT)).toBe(composeProjectName(ROOT))
	})

	test('refuses a name Compose would not accept', () => {
		expect(() => resolveComposeProject({ [COMPOSE_PROJECT_VARIABLE]: 'Me Local' }, undefined, ROOT)).toThrow(COMPOSE_PROJECT_VARIABLE)
	})

	test('is recorded, and a stack prepared before the record keeps the derived name', () => {
		withStateDir(
			{ [COMPOSE_PROJECT_FILE]: `${COMPOSE_PROJECT_VARIABLE}=me_local\n`, 'iam.env': '' },
			(dir) => expect(readRecordedComposeProject(dir, ROOT)).toBe('me_local'),
		)
		withStateDir({ 'iam.env': '' }, (dir) => expect(readRecordedComposeProject(dir, ROOT)).toBe(composeProjectName(ROOT)))
		withStateDir({}, (dir) => expect(readRecordedComposeProject(dir, ROOT)).toBeUndefined())
		withStateDir({ [COMPOSE_PROJECT_FILE]: 'garbage' }, (dir) => expect(() => readRecordedComposeProject(dir, ROOT)).toThrow('malformed'))
	})

	test('refuses another name until a reset, and accepts its own or none', () => {
		expect(() => refuseRenamedProject('old', 'me_local')).toThrow('is the compose project old, not me_local')
		refuseRenamedProject('me_local', 'me_local')
		refuseRenamedProject(undefined, 'me_local')
	})
})
