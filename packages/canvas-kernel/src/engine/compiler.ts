import { ensureRuntimeDir, userRuntimeDir } from '@fabrika/daemon-kit'
import { randomUUID } from 'crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { parse as parseMermaid } from 'mermaid-parser-bundle'
import { dirname, isAbsolute, join, resolve, sep } from 'path'
import { type ComponentChildren, type ComponentType, Fragment, h, isValidElement, type Key } from 'preact'
import renderToString from 'preact-render-to-string'
import { assertCanvasFileReadable, type AssertReadable, CanvasFileAdmissionError, readCanvasFile } from './file-admission'

export type CompileResult =
	| { ok: true; js: string }
	| { ok: false; error: string }

type RequiredPropKind = 'array' | 'string'

/**
 * One name the compiler makes available to authored JSX without an import.
 *
 * `requiredProps` is enforced during the render validation pass below, so a
 * canvas that forgets a prop fails at push time with a precise message instead
 * of rendering blank in the browser.
 */
export interface CanvasComponentSpec {
	requiredProps?: Record<string, RequiredPropKind>
}

export type CanvasComponents = Record<string, CanvasComponentSpec>

/**
 * The components every canvas host provides. Order is the order they appear in
 * the injected destructure, so keep it stable for readable generated code.
 */
export const KERNEL_COMPONENTS: CanvasComponents = {
	Section: { requiredProps: { title: 'string' } },
	Item: { requiredProps: { id: 'string', label: 'string' } },
	Task: { requiredProps: { id: 'string', label: 'string' } },
	FilePreview: { requiredProps: { path: 'string' } },
	CodeBlock: {},
	Callout: {},
	Mermaid: {},
	Table: { requiredProps: { headers: 'array', rows: 'array' } },
	Priority: { requiredProps: { level: 'string' } },
	Checklist: { requiredProps: { items: 'array' } },
	Note: {},
	Diff: { requiredProps: { before: 'string', after: 'string' } },
	Choice: { requiredProps: { id: 'string', label: 'string', options: 'array' } },
	MultiChoice: { requiredProps: { id: 'string', label: 'string', options: 'array' } },
	UserInput: { requiredProps: { id: 'string', label: 'string' } },
	RangeInput: { requiredProps: { id: 'string', label: 'string' } },
	ImageView: { requiredProps: { src: 'string' } },
	Markdown: {},
	useFeedback: {},
	useAnnotations: {},
}

export interface CompileOptions {
	/** Admission for static file reads, including resolved imports. Not a JavaScript sandbox. */
	assertReadable?: AssertReadable
	/** Resolves `<FilePreview>` / `<Markdown file>` references at compile time. */
	projectRoot?: string
	/** Scratch dir for the temp `.jsx` handed to Bun.build. Created on demand. */
	tempDir?: string
	/**
	 * Host components to add on top of KERNEL_COMPONENTS, keyed by name. Each one
	 * must also be exported from the host's `#canvas/components` barrel — that is
	 * what the injected import actually reads at runtime. Re-declaring a kernel
	 * name overrides its spec.
	 */
	components?: CanvasComponents
}

function componentImports(components: CanvasComponents): string {
	return `import React from 'react';
import * as C from '#canvas/components';
const { ${Object.keys(components).join(', ')} } = C;
`
}

// --- Validation via Preact --------------------------------------------------
// After Bun.build() succeeds we strip ESM syntax from the compiled output,
// provide Preact as the React implementation with lightweight stub components,
// and actually render the component tree.  Any runtime error (undefined vars,
// broken template literals, …) is caught and reported back to the CLI.

interface StubProps {
	children?: ComponentChildren
	[key: string]: unknown
}

/** jsx/jsxs(type, props, key) and jsxDEV(type, props, key, isStaticChildren, source, self) → VNode */
function mockJsx(type: ComponentType<StubProps> | string, props: StubProps | null, key?: Key) {
	const { children, ...rest } = props ?? {}
	return h(type, { ...rest, key }, children)
}

function isObject(value: unknown): value is object {
	return typeof value === 'object' && value !== null
}

function isIterable(value: unknown): value is Iterable<unknown> {
	return isObject(value) && Symbol.iterator in value && typeof value[Symbol.iterator] === 'function'
}

function errorMessage(error: unknown): string | undefined {
	return isObject(error) && 'message' in error && typeof error.message === 'string' ? error.message : undefined
}

function childArray<T>(children: T | T[]): T[] {
	return Array.isArray(children) ? children : [children]
}

/** Passthrough component — just renders its children */
const Stub = ({ children }: StubProps) => h(Fragment, null, children)

function validatingStub(component: string, requiredProps: Record<string, RequiredPropKind>) {
	return (props: StubProps) => {
		for (const [prop, kind] of Object.entries(requiredProps)) {
			const value = props[prop]
			const valid = kind === 'array' ? Array.isArray(value) : typeof value === kind
			if (!valid) {
				throw new Error(`${component}: required prop \`${prop}\` must be ${kind === 'array' ? 'an array' : `a ${kind}`}`)
			}
		}
		return h(Fragment, null, props.children)
	}
}

// Mermaid stub collects diagram sources for post-render validation
let collectedMermaidSources: string[] = []

/** Names whose stub does more than check props, so a manifest entry cannot
 *  describe them. Hooks return shapes that survive destructuring. */
const SPECIAL_STUBS: Record<string, unknown> = {
	Mermaid: ({ children }: StubProps) => {
		const source = typeof children === 'string' ? children : String(children ?? '')
		if (source.trim()) collectedMermaidSources.push(source.trim())
		return null
	},
	useFeedback: () => ({ submit: () => {}, value: null }),
	useAnnotations: () => ({ annotations: [], addAnnotation: () => {} }),
}

function buildStubs(components: CanvasComponents): Record<string, unknown> {
	const stubs: Record<string, unknown> = {}
	for (const [name, spec] of Object.entries(components)) {
		const special = SPECIAL_STUBS[name]
		stubs[name] = special ?? (spec.requiredProps ? validatingStub(name, spec.requiredProps) : Stub)
	}
	return stubs
}

const MOCK_REACT = {
	createElement: h,
	Fragment,
	useState: <T>(init: T) => [init, () => {}],
	useEffect: () => {},
	useRef: <T>(init: T) => ({ current: init }),
	useMemo: <T>(fn: () => T) => fn(),
	useCallback: <T>(fn: T) => fn,
	useReducer: <S>(_reducer: unknown, init: S) => [init, () => {}],
	useContext: () => ({}),
	createContext: () => ({ Provider: Stub, Consumer: Stub }),
	useLayoutEffect: () => {},
	useImperativeHandle: () => {},
	useDebugValue: () => {},
	useDeferredValue: <T>(v: T) => v,
	useTransition: () => [false, (fn: () => void) => fn()],
	useId: () => 'mock',
	useSyncExternalStore: <T>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
	memo: <T>(c: T) => c,
	forwardRef: <T>(c: T) => c,
	lazy: <T>(c: T) => c,
	Children: {
		map: <T, R>(c: T | T[], fn: (child: T, index: number) => R) => childArray(c).map(fn),
		toArray: <T>(c: T | T[]) => childArray(c),
	},
	isValidElement: () => true,
	cloneElement: h,
	Suspense: Stub,
	StrictMode: Stub,
}

/** One ESM import Bun emits for an external module: a default, namespace or named clause, alone on its line. */
const IMPORT_LINE = /^import\s+(\w+|\*\s+as\s+\w+|\{[^}]*\})\s+from\s+"([^"]+)";?$/
const DEFAULT_EXPORT_TAIL = /(?:export\s*\{\s*(\w+)\s+as\s+default\s*\}|export\s+default\s+(\w+));?\s*$/
/** The parameter of the validation function that holds `validationModules`. */
const MODULES_PARAM = '__canvasModules'

/** What validation provides for each external module a bundle imports. A production build (Bun 1.5's default) emits jsx and jsxs. */
function validationModules(stubs: Record<string, unknown>): Record<string, Record<string, unknown>> {
	const jsxRuntime = { jsx: mockJsx, jsxs: mockJsx, jsxDEV: mockJsx, Fragment }
	return {
		react: { ...MOCK_REACT, default: MOCK_REACT },
		'react/jsx-runtime': jsxRuntime,
		'react/jsx-dev-runtime': jsxRuntime,
		'#canvas/components': stubs,
	}
}

/** The binding an import clause declares, read from `validationModules`: a name Bun renamed (`jsxs as jsxs2`) keeps it. */
function importBinding(clause: string, module: string): string {
	const source = `${MODULES_PARAM}[${JSON.stringify(module)}]`
	if (clause.startsWith('{')) return `const ${clause.replace(/\b(\w+)\s+as\s+(\w+)\b/g, '$1: $2')} = ${source};`
	if (clause.startsWith('*')) return `const ${clause.replace(/^\*\s+as\s+/, '')} = ${source};`
	return `const ${clause} = ${source}.default;`
}

/**
 * Replaces the module syntax of Bun's bundle: each import is a whole line, the default export ends the file. Matching
 * across lines or mid-line would also match string contents, which the bundle holds decoded. An import of a module
 * validation provides becomes a binding from it; any other is removed.
 */
function stripModuleSyntax(js: string, provided: ReadonlySet<string>): { code: string; defaultName: string | null } {
	const body = js.split('\n').flatMap((line) => {
		const match = IMPORT_LINE.exec(line)
		if (!match) return [line]
		const [, clause = '', module = ''] = match
		return provided.has(module) ? [importBinding(clause, module)] : []
	}).join('\n')
	const tail = DEFAULT_EXPORT_TAIL.exec(body)
	if (!tail) return { code: body, defaultName: null }
	return { code: body.slice(0, tail.index), defaultName: tail[1] ?? tail[2] ?? null }
}

async function validateCompiledPlan(js: string, stubs: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
	const modules = validationModules(stubs)
	const { code, defaultName } = stripModuleSyntax(js, new Set(Object.keys(modules)))

	const callDefault = defaultName
		? `\nreturn typeof ${defaultName} === "function" ? ${defaultName}() : null;`
		: '\nreturn null;'

	try {
		collectedMermaidSources = []
		const fn = new Function(MODULES_PARAM, code + callDefault)
		const rendered: unknown = fn(modules)
		const tree = Array.isArray(rendered) ? h(Fragment, null, rendered) : rendered
		if (isValidElement(tree)) renderToString(tree)
	} catch (e) {
		return { ok: false, error: errorMessage(e) || String(e) }
	}

	// Validate collected Mermaid diagram sources
	for (const source of collectedMermaidSources) {
		try {
			await parseMermaid(source)
		} catch (e) {
			const msg = (errorMessage(e) || 'Invalid diagram').split('\n')[0]
			return { ok: false, error: `Mermaid syntax error: ${msg}` }
		}
	}

	return { ok: true }
}

/**
 * Normalize a Bun build/transpile failure into a precise, actionable string.
 *
 * Bun surfaces JSX syntax errors through three different shapes, all handled
 * here so the CLI never again prints a bare "Parse error" / "Bundle failed":
 *   - `Bun.Transpiler.transformSync` throws a `BuildMessage` (has `.position`).
 *   - `Bun.build()` returns `{ success: false, logs: [BuildMessage] }`.
 *   - `Bun.build()` throws an `AggregateError` whose `.errors[0]` is a
 *     `BuildMessage` — the case the old catch discarded, returning only the
 *     useless top-level "Bundle failed".
 *
 * `lineOffset` is the number of lines Canvas prepended (component imports +
 * wrapper) so the reported line maps back to the user's authored file. When a
 * position is available we append `(line N, col M)` plus a one-line code frame
 * with a caret — that suffix is also what lets the CLI classify the error as a
 * user error and skip a pointless daemon restart (see push.ts).
 */
function formatBuildError(err: unknown, lineOffset: number): string {
	// Collect every candidate that might carry a `.position`, most specific first.
	const candidates: unknown[] = []
	if (positionOf(err)) candidates.push(err)
	candidates.push(...nestedErrors(err))
	if (!candidates.length && isIterable(err)) {
		try {
			candidates.push(...err)
		} catch {}
	}
	const detail = candidates.find((candidate) => positionOf(candidate)) ?? candidates[0] ?? err
	const [message = 'Syntax error'] = (errorMessage(detail) || errorMessage(err) || 'Syntax error').split('\n')

	const pos = positionOf(detail)
	if (!pos || !('line' in pos) || typeof pos.line !== 'number') return message

	const column = 'column' in pos && typeof pos.column === 'number' ? pos.column : undefined
	const loc = ` (line ${pos.line - lineOffset}, col ${column})`
	let frame = ''
	if ('lineText' in pos && typeof pos.lineText === 'string') {
		const caret = ' '.repeat(Math.max(0, column ?? 0)) + '^'
		frame = `\n  ${pos.lineText}\n  ${caret}`
	}
	return `${message}${loc}${frame}`
}

/** A Bun `BuildMessage` carries its source location as `.position`. */
function positionOf(value: unknown): object | undefined {
	return isObject(value) && 'position' in value && isObject(value.position) ? value.position : undefined
}

/** An `AggregateError` thrown by `Bun.build()` carries its `BuildMessage`s as `.errors`. */
function nestedErrors(value: unknown): unknown[] {
	return isObject(value) && 'errors' in value && Array.isArray(value.errors) ? value.errors : []
}

const RELATIVE_SPECIFIER = /^\.\.?[\\/]/
const NODE_MODULES_SEGMENT = `${sep}node_modules${sep}`

/**
 * Whether a package.json from `dir` up to the filesystem root may change where Bun resolves a path. Read unguarded, as
 * Bun's resolver reads them for its directory metadata; only this answer leaves. The guard refuses every manifest outside
 * its root (a monorepo's, /tmp's), so asking it would leave such projects to the stale listing. One decision per build.
 */
function packageScopeMayRemap(dir: string, decisions: Map<string, boolean>): boolean {
	for (let current = dir;; current = dirname(current)) {
		const manifest = join(current, 'package.json')
		let remaps = decisions.get(manifest)
		if (remaps === undefined) {
			remaps = manifestMayRemap(manifest)
			decisions.set(manifest, remaps)
		}
		if (remaps) return true
		if (dirname(current) === current) return false
	}
}

/** A manifest with a `browser` field, or one that is not a regular file or does not parse. */
function manifestMayRemap(manifest: string): boolean {
	if (!lstatSync(manifest, { throwIfNoEntry: false })) return false
	try {
		if (!statSync(manifest).isFile()) return true
		const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf-8'))
		return !isObject(parsed) || 'browser' in parsed
	} catch {
		return true
	}
}

/**
 * Resolves an absolute or relative import of an existing file from the disk. Bun up to 1.4.5 resolved a build queued
 * behind another with that build's directory listings, which miss a file created in between (oven-sh/bun#49710, fixed in
 * 1.5.0). Imports inside `node_modules` or a package scope that may remap them, and every other specifier, stay with
 * Bun's resolver. Admission is `onLoad`'s.
 */
function fileResolution(): Bun.BunPlugin {
	return {
		name: 'canvas-file-resolution',
		setup(build) {
			const manifestDecisions = new Map<string, boolean>()
			build.onResolve({ filter: /.*/, namespace: 'file' }, ({ path, importer }) => {
				const relative = RELATIVE_SPECIFIER.test(path)
				if (!relative && !isAbsolute(path)) return undefined
				if (relative && !isAbsolute(importer)) return undefined
				const target = relative ? resolve(dirname(importer), path) : resolve(path)
				if (importer.includes(NODE_MODULES_SEGMENT) || target.includes(NODE_MODULES_SEGMENT)) return undefined
				try {
					if (!statSync(target).isFile()) return undefined
					// The real path, as Bun's resolver gives it: a module's own relative imports resolve from where it is.
					const real = realpathSync(target)
					const scopes = new Set([dirname(target), dirname(real), ...(importer ? [dirname(importer)] : [])])
					for (const scope of scopes) if (packageScopeMayRemap(scope, manifestDecisions)) return undefined
					return { path: real }
				} catch {
					return undefined
				}
			})
		},
	}
}

export async function compileJsx(jsx: string, options: CompileOptions = {}): Promise<CompileResult> {
	const { projectRoot } = options
	const components = options.components ? { ...KERNEL_COMPONENTS, ...options.components } : KERNEL_COMPONENTS
	const componentPreamble = componentImports(components)
	// Strip leading pragma / block / line comments (e.g. `/** @jsxImportSource ... */`).
	// Authored JSX sometimes carries a JSX-runtime pragma from another toolchain;
	// Canvas injects its own imports and uses the React automatic runtime, so the
	// pragma is unused. Left in place it sits at the top level of the wrapped
	// fragment as plain text (JSX only treats `{/* */}` as a comment) and renders
	// literally on the page.
	let stripped: string
	do {
		stripped = jsx
		jsx = jsx.replace(/^\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*)\s*/, '')
	} while (jsx !== stripped)

	// Resolve file contents at compile time
	if (projectRoot) {
		try {
			jsx = resolveFilePreviews(jsx, projectRoot, options.assertReadable)
			jsx = resolveMarkdownFiles(jsx, projectRoot, options.assertReadable)
		} catch (error) {
			if (error instanceof CanvasFileAdmissionError) return { ok: false, error: error.message }
			throw error
		}
	}

	// Strip template literals and strings so `export default` inside CodeBlock
	// content (e.g. {`export default defineConfig(...)`}) doesn't false-positive.
	const strippedJsx = jsx
		.replace(/\{`[^`]*`\}/gs, '') // {`...`} template expressions
		.replace(/`[^`]*`/gs, '') // standalone template literals
		.replace(/"[^"]*"/g, '') // double-quoted strings
		.replace(/'[^']*'/g, '') // single-quoted strings
	const hasDefaultExport = /export\s+default\b/.test(strippedJsx)

	const source = hasDefaultExport
		? `${componentPreamble}\n${jsx}`
		: `${componentPreamble}\nexport default function Plan() {\n  return (<>${jsx}</>);\n}\n`

	// Offset: injected import lines + wrapper lines (export default function
	// Plan() + return). Used to map Bun's line numbers back to the authored file.
	const wrapperLines = hasDefaultExport ? 1 : 2
	const lineOffset = componentPreamble.split('\n').length - 1 + wrapperLines

	// Pre-validate syntax with Bun.Transpiler — gives precise error positions,
	// unlike Bun.build() which throws opaque "Bundle failed" for syntax errors.
	try {
		// Guarded builds validate each executable module in onLoad before Bun can run macros.
		if (!options.assertReadable) {
			const transpiler = new Bun.Transpiler({ loader: 'jsx' })
			transpiler.transformSync(source)
		}
	} catch (syntaxError) {
		return { ok: false, error: formatBuildError(syntaxError, lineOffset) }
	}

	// The fallback for hosts that compile without wiring CanvasPaths.
	const compileDir = options.tempDir ?? join(ensureRuntimeDir(userRuntimeDir('canvas-kernel')), 'compile')
	mkdirSync(compileDir, { recursive: true })
	const tmpFile = join(compileDir, `plan-${randomUUID()}.jsx`)
	const configFile = `${tmpFile}.json`
	let admissionFailed = false

	try {
		writeFileSync(tmpFile, source)

		try {
			if (options.assertReadable) writeFileSync(configFile, '{}')
			const buildOptions: Bun.BuildConfig = {
				entrypoints: [tmpFile],
				format: 'esm',
				external: ['react', 'react-dom', '#canvas/components', '#canvas/runtime'],
				jsx: { runtime: 'automatic', importSource: 'react' },
				...(options.assertReadable
					? {
						tsconfig: configFile,
						plugins: [{
							name: 'canvas-file-admission',
							setup(build: Bun.PluginBuilder) {
								build.onResolve({ filter: /^data:/i }, () => {
									admissionFailed = true
									throw new CanvasFileAdmissionError()
								})
								build.onLoad({ filter: /.*/, namespace: 'file' }, ({ path, loader }) => {
									try {
										assertCanvasFileReadable(path, options.assertReadable)
									} catch {
										admissionFailed = true
										throw new CanvasFileAdmissionError()
									}
									if (loader === 'js' || loader === 'jsx' || loader === 'ts' || loader === 'tsx') {
										const contents = readFileSync(path)
										// Bun 1.3.14 supports macro:false, but its TranspilerOptions declaration omits false.
										new Bun.Transpiler({ loader, macro: false } as unknown as Bun.TranspilerOptions).transformSync(contents)
										return { contents, loader }
									}
									return undefined
								})
							},
						}, fileResolution()],
					}
					: {}),
			}
			const result = await Bun.build(buildOptions)
			if (admissionFailed) return { ok: false, error: new CanvasFileAdmissionError().message }

			if (!result.success) {
				// Resolver metadata can bypass onLoad; its diagnostics may contain unadmitted source text.
				if (options.assertReadable) return { ok: false, error: 'Canvas compilation failed' }
				const errorLogs = result.logs.filter((l) => l.level === 'error')
				const errors = errorLogs
					.map((l) => formatBuildError(l, lineOffset))
					.join('\n')
				return { ok: false, error: errors || 'Bundle failed' }
			}

			const [output] = result.outputs
			if (!output) return { ok: false, error: 'Bundle produced no output' }

			const js = await output.text()
			const validation = await validateCompiledPlan(js, buildStubs(components))
			if (!validation.ok) {
				return { ok: false, error: `Runtime error: ${validation.error}` }
			}
			return { ok: true, js }
		} catch (buildError) {
			if (admissionFailed) return { ok: false, error: new CanvasFileAdmissionError().message }
			if (options.assertReadable) return { ok: false, error: 'Canvas compilation failed' }
			// A real syntax error surfaces as an AggregateError carrying BuildMessages
			// (with positions) — format it precisely. The opaque "Unknown Error, TODO"
			// corruption case (internal bundler state gets corrupted in long-running
			// processes) has no sub-errors; pass it through so the CLI restarts the
			// daemon and retries.
			const hasDetail = positionOf(buildError) || nestedErrors(buildError).length > 0
			if (hasDetail) {
				return { ok: false, error: formatBuildError(buildError, lineOffset) }
			}
			return { ok: false, error: errorMessage(buildError) || 'Unknown Error' }
		}
	} catch (e) {
		if (options.assertReadable) return { ok: false, error: 'Canvas compilation failed' }
		return { ok: false, error: errorMessage(e) ?? String(e) }
	} finally {
		try {
			unlinkSync(tmpFile)
		} catch {}
		try {
			unlinkSync(configFile)
		} catch {}
	}
}

/**
 * Find <Markdown file="..." /> tags and inject __content with the file contents
 * resolved at compile time.
 */
function resolveMarkdownFiles(jsx: string, projectRoot: string, assertReadable?: AssertReadable): string {
	return jsx.replace(
		/<Markdown\b([^>]*?)\/>/g,
		(match, attrs: string) => {
			const filePath = attrs.match(/file=["']([^"']+)["']/)?.[1]
			if (!filePath) return match

			const absPath = assertReadable ? resolve(projectRoot, filePath) : join(projectRoot, filePath)

			try {
				const content = readCanvasFile(absPath, assertReadable)
				const escaped = JSON.stringify(content)
				return `<Markdown${attrs} __content={${escaped}} />`
			} catch (error) {
				if (error instanceof CanvasFileAdmissionError) throw error
				return match
			}
		},
	)
}

/**
 * Find <FilePreview path="..." /> tags and inject __content with the file contents
 * resolved at compile time so the browser doesn't need to fetch.
 */
function resolveFilePreviews(jsx: string, projectRoot: string, assertReadable?: AssertReadable): string {
	// Match <FilePreview ... /> (self-closing)
	return jsx.replace(
		/<FilePreview\b([^>]*?)\/>/g,
		(match, attrs: string) => {
			const filePath = attrs.match(/path=["']([^"']+)["']/)?.[1]
			if (!filePath) return match

			const absPath = assertReadable ? resolve(projectRoot, filePath) : join(projectRoot, filePath)

			try {
				let content = readCanvasFile(absPath, assertReadable)

				// Apply lines filter if present
				const linesMatch = attrs.match(/lines=\{?\[(\d+)\s*,\s*(\d+)\]\}?/)
				if (linesMatch?.[1] && linesMatch[2]) {
					const start = parseInt(linesMatch[1], 10)
					const end = parseInt(linesMatch[2], 10)
					content = content.split('\n').slice(start - 1, end).join('\n')
				}

				// Escape for embedding in JSX string
				const escaped = JSON.stringify(content)
				return `<FilePreview${attrs} __content={${escaped}} />`
			} catch (error) {
				if (error instanceof CanvasFileAdmissionError) throw error
				return match
			}
		},
	)
}

/** A component prop whose string value names a local file. */
export type FileReferenceProp = readonly [tag: string, prop: string]

/** The kernel props that name a local file: what `/api/file` and `/api/image` are asked for when the canvas renders. */
const FILE_REFERENCE_PROPS: readonly FileReferenceProp[] = [
	['FilePreview', 'path'],
	['Markdown', 'file'],
	['ImageView', 'src'],
]

/**
 * The paths a canvas names as string literals in `FilePreview path`, `Markdown file`, `ImageView src` and the host's
 * `hostProps`, as written. A path computed at run time is not found, so a host that serves files by this list serves
 * such a path only when it would serve it anyway.
 */
export function canvasFileReferences(jsx: string, hostProps: readonly FileReferenceProp[] = []): string[] {
	const references = new Set<string>()
	for (const [tag, prop] of [...FILE_REFERENCE_PROPS, ...hostProps]) {
		const valuePattern = new RegExp(`(?:^|\\s)${prop}=(?:"([^"]+)"|'([^']+)'|\\{\\s*(?:"([^"]+)"|'([^']+)')\\s*\\})`)
		for (const start of jsx.matchAll(new RegExp(`<${tag}\\b`, 'g'))) {
			const from = start.index + start[0].length
			const path = jsx.slice(from, tagEnd(jsx, from)).match(valuePattern)?.slice(1).find((group) => group !== undefined)
			if (path !== undefined) references.add(path)
		}
	}
	return [...references]
}

/** Where the opening tag whose attributes start at `from` ends: the first `>` (or a stray `<`) outside a quoted or `{…}` value. */
function tagEnd(jsx: string, from: number): number {
	let quote: string | null = null
	let depth = 0
	for (let index = from; index < jsx.length; index++) {
		const char = jsx[index]
		if (quote !== null) {
			if (char === quote) quote = null
		} else if (char === '"' || char === "'" || char === '`') {
			quote = char
		} else if (char === '{') {
			depth++
		} else if (char === '}') {
			depth--
		} else if (char === '>' && depth === 0) {
			return index
		} else if (char === '<' && depth === 0) {
			return index
		}
	}
	return jsx.length
}

/** @deprecated Use `compileJsx(jsx, { projectRoot, tempDir })`. */
export async function compilePlan(jsx: string, projectRoot?: string): Promise<CompileResult> {
	return compileJsx(jsx, { projectRoot })
}
