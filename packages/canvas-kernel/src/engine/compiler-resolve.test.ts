import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { compileJsx, type CompileResult } from './compiler'

let base = ''
let root = ''
let outside = ''
let tempDir = ''

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), 'canvas-resolve-')))
	root = join(base, 'project')
	outside = join(base, 'outside')
	tempDir = join(base, 'compile')
	for (const dir of [root, outside, tempDir]) mkdirSync(dir)
})

afterEach(() => {
	rmSync(base, { recursive: true, force: true })
})

/** Admits only paths under the project root and the compile directory, as a host's guard does. */
function assertUnderRoot(path: string): void {
	if (!path.startsWith(root + sep) && !path.startsWith(tempDir + sep)) throw new Error('outside the project')
}

const importing = (specifier: string) =>
	`import value from ${JSON.stringify(specifier)}; export default function Plan() { return <div>{value}</div> }`

const refused: CompileResult = { ok: false, error: 'Canvas file access refused' }

test('resolves a file created after an earlier build in the same process listed its directory', async () => {
	// Bun up to 1.4.5 reused a directory listing for a build queued behind the build that listed it. Both builds are
	// queued before the first one runs, and the first one's admission check creates the file the second imports.
	// The project also sits below a package.json outside the allowed root, as in a monorepo or under a shared /tmp.
	const listed = join(root, 'listed.js')
	const created = join(root, 'created.js')
	writeFileSync(join(base, 'package.json'), JSON.stringify({ name: 'workspace', private: true }))
	writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'project', type: 'module' }))
	writeFileSync(listed, 'export default "listed"')
	const assertReadable = (path: string) => {
		assertUnderRoot(path)
		if (path === listed && !existsSync(created)) writeFileSync(created, 'export default "created-after-listing"')
	}
	const first = compileJsx(importing(listed), { tempDir, assertReadable })
	const second = compileJsx(importing(created), { tempDir, assertReadable })
	expect(await first).toMatchObject({ ok: true })
	const result = await second
	expect(result).toMatchObject({ ok: true })
	if (result.ok) expect(result.js).toContain('created-after-listing')
})

test('an unguarded compile resolves files created after an earlier build listed their directory, also with import attributes', async () => {
	// Up to Bun 1.4.5 a build queued behind the build that listed a directory reused that listing (oven-sh/bun#49710).
	// The agent-canvas host compiles unguarded, on Bun's own resolver; the earlier build's onLoad creates the files.
	const listed = join(root, 'listed.js')
	const listingEntry = join(root, 'listing-entry.js')
	writeFileSync(listed, 'export default "listed"')
	writeFileSync(listingEntry, `import listed from './listed.js'; console.log(listed)`)
	const plain = join(root, 'plain.js')
	// An extension with no loader of its own: only the attribute makes these text and JSON, not an asset URL.
	const text = join(root, 'notes.data')
	const json = join(root, 'values.data')
	const createFiles = () => {
		writeFileSync(plain, 'export default "plain-created-after-listing"')
		writeFileSync(text, 'text-created-after-listing')
		writeFileSync(json, JSON.stringify({ marker: 'json-created-after-listing' }))
		return undefined
	}
	const listing = Bun.build({
		entrypoints: [listingEntry],
		plugins: [{
			name: 'create-after-listing',
			setup(build) {
				build.onLoad({ filter: /listed\.js$/ }, createFiles)
			},
		}],
	})
	const compiled = compileJsx(
		[
			`import plain from ${JSON.stringify(plain)}`,
			`import text from ${JSON.stringify(text)} with { type: 'text' }`,
			`import data from ${JSON.stringify(json)} with { type: 'json' }`,
			'export default function Plan() { return <div>{plain} {text} {data.marker}</div> }',
		].join('\n'),
		{ tempDir },
	)
	expect(await listing).toMatchObject({ success: true })
	const result = await compiled
	expect(result).toMatchObject({ ok: true })
	if (result.ok) {
		for (const marker of ['plain', 'text', 'json']) expect(result.js).toContain(`${marker}-created-after-listing`)
	}
})

test('the guard admits absolute, relative and bare imports that stay under the allowed root', async () => {
	mkdirSync(join(root, 'lib'))
	mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
	writeFileSync(join(root, 'node_modules', 'pkg', 'package.json'), JSON.stringify({ name: 'pkg', main: 'index.js' }))
	writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'export default "bare"')
	writeFileSync(join(root, 'lib', 'sibling.js'), 'export default "relative"')
	writeFileSync(join(root, 'lib', 'extensionless.ts'), 'export default "extensionless"')
	const dependency = join(root, 'lib', 'dependency.js')
	writeFileSync(
		dependency,
		`import bare from 'pkg'; import relative from './sibling.js'; import extensionless from './extensionless'; export default bare + relative + extensionless`,
	)
	const result = await compileJsx(importing(dependency), { tempDir, assertReadable: assertUnderRoot })
	expect(result).toMatchObject({ ok: true })
	if (result.ok) {
		for (const marker of ['bare', 'relative', 'extensionless']) expect(result.js).toContain(marker)
	}
})

test("a package's browser field still remaps its own relative imports, also through a workspace symlink", async () => {
	const browserPackage = (dir: string) => {
		mkdirSync(dir, { recursive: true })
		writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'wpkg', main: 'index.js', browser: { './server.js': './browser.js' } }))
		writeFileSync(join(dir, 'index.js'), `export { default } from './server.js'`)
		writeFileSync(join(dir, 'server.js'), 'export default "server-implementation"')
		writeFileSync(join(dir, 'browser.js'), 'export default "browser-implementation"')
	}
	const local = join(root, 'local')
	const workspace = join(root, 'packages', 'wpkg')
	browserPackage(local)
	browserPackage(workspace)
	mkdirSync(join(root, 'node_modules'))
	symlinkSync(workspace, join(root, 'node_modules', 'wpkg'))
	const bridge = join(root, 'bridge.js')
	writeFileSync(bridge, `export { default } from 'wpkg'`)
	for (const specifier of [join(local, 'index.js'), bridge]) {
		const result = await compileJsx(importing(specifier), { tempDir, assertReadable: assertUnderRoot })
		expect({ specifier, result }).toMatchObject({ specifier, result: { ok: true } })
		if (result.ok) {
			expect(result.js).toContain('browser-implementation')
			expect(result.js).not.toContain('server-implementation')
		}
	}
})

test('the guard refuses absolute, dot-dot, symlink and bare imports that leave the allowed root', async () => {
	const secret = join(outside, 'secret.js')
	writeFileSync(secret, 'export default "outside-secret"')
	mkdirSync(join(outside, 'pkg'))
	writeFileSync(join(outside, 'pkg', 'package.json'), JSON.stringify({ name: 'pkg', main: 'index.js' }))
	writeFileSync(join(outside, 'pkg', 'index.js'), 'export default "outside-secret"')
	mkdirSync(join(root, 'node_modules'))
	symlinkSync(join(outside, 'pkg'), join(root, 'node_modules', 'pkg'))
	symlinkSync(secret, join(root, 'link.js'))
	symlinkSync(outside, join(root, 'linked-dir'))

	// Built by hand, because join() would remove the `..` segment.
	const dotDot = `${root}${sep}..${sep}outside${sep}secret.js`
	const direct = [secret, dotDot, join(root, 'link.js'), join(root, 'linked-dir', 'secret.js')]
	const transitive = ['../outside/secret.js', './link.js', './linked-dir/secret.js', './linked-dir/secret', 'pkg', secret, dotDot]
	for (const specifier of direct) {
		const result = await compileJsx(importing(specifier), { tempDir, assertReadable: assertUnderRoot })
		expect({ specifier, result }).toEqual({ specifier, result: refused })
	}
	for (const specifier of transitive) {
		const dependency = join(root, 'dependency.js')
		writeFileSync(dependency, `export { default } from ${JSON.stringify(specifier)}`)
		const result = await compileJsx(importing(dependency), { tempDir, assertReadable: assertUnderRoot })
		expect({ specifier, result }).toEqual({ specifier, result: refused })
	}
})

test('the guard refuses an import that resolves to nothing without naming it', async () => {
	const missing = join(outside, 'missing-secret-name.js')
	const result = await compileJsx(importing(missing), { tempDir, assertReadable: assertUnderRoot })
	expect(result).toEqual({ ok: false, error: 'Canvas compilation failed' })
})
