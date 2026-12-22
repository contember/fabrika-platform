/**
 * Names the Bun runtime, its loader and its shells read to decide what a process runs, loads or sends its traffic
 * through (`BUN_OPTIONS=--eval=…` runs code from the value alone). A provider that writes an application's values into
 * the environment of its processes refuses them, because whoever may manage those values is not whoever writes its code.
 * `NODE_OPTIONS` is absent: the Bun runtime does not read it.
 */
const RUNTIME_NAMES: ReadonlySet<string> = new Set([
	'PATH',
	'HOME',
	'SHELL',
	'TMPDIR',
	'ENV',
	'BASH_ENV',
	'LD_PRELOAD',
	'LD_LIBRARY_PATH',
	'LD_AUDIT',
	'SSL_CERT_FILE',
	'SSL_CERT_DIR',
	'HTTP_PROXY',
	'HTTPS_PROXY',
	'ALL_PROXY',
	'http_proxy',
	'https_proxy',
	'all_proxy',
])
const RUNTIME_PREFIXES: readonly string[] = ['BUN_', 'BASH_FUNC_']

/** Whether the runtime of an application's processes reads `name` itself. */
export function isRuntimeVariableName(name: string): boolean {
	return RUNTIME_NAMES.has(name) || RUNTIME_PREFIXES.some((prefix) => name.startsWith(prefix))
}
