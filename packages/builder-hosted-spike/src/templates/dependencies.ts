import type { RepositoryFile } from './contracts'

// Registry metadata and integrity hashes verified for these exact versions; no install occurs in the builder.
const packages = {
	'@fabrika/auth': [
		'@fabrika/auth@0.0.4',
		'',
		{ dependencies: { jose: '^5.9.0', '@fabrika/auth-core': '^0.0.4' } },
		'sha512-6ZQudLM9D1R4njH+KCOCLSw19uNCBOZ61/gr7hBxmCf9hq6PYbGZULEflg1WEcaaTg0yCc3S4L3vI/SS1LRv0Q==',
	],
	'@fabrika/auth-core': [
		'@fabrika/auth-core@0.0.4',
		'',
		{},
		'sha512-/lZ4F94IeLoZgc+yIWxP9EWRib2rQ1ljT6uiC9lfbWwVy8S8J/oAioxeKFSL4ZVPW1KoM9Bu6EW7aPBPjH8olA==',
	],
	'@fabrika/provider-cloudflare': ['@fabrika/provider-cloudflare@0.0.4', '', {
		dependencies: {
			'oblaka-iac': '^0.0.18',
			'@fabrika/auth': '^0.0.4',
			'@fabrika/engine': '^0.0.4',
			'@fabrika/proxy-core': '^0.0.4',
			'@fabrika/proxy-contract': '^0.0.4',
			'@fabrika/provider-contract': '^0.0.4',
		},
	}, 'sha512-A9CvcYITY6gyeU6ZezNB3yTufQZsJLJNsHA+onO4fx0qwBqo24lu3Ri0yqj6/ObjORLyF1jm0xe1a6RlVkcWlA=='],
	'@fabrika/provider-zerops': ['@fabrika/provider-zerops@0.0.4', '', {
		dependencies: {
			'@fabrika/auth': '^0.0.4',
			'@fabrika/auth-core': '^0.0.4',
			'@fabrika/proxy-contract': '^0.0.4',
			'@fabrika/provider-contract': '^0.0.4',
		},
	}, 'sha512-KzUJVaJr8k17N168qLqhc6JMGIwkGjU9aybkUc6k+M5v+e+pKTYIv0ws0lAWo9qi8uhV6mm3XOldzz5uJ7VvUA=='],
	'@fabrika/provider-contract': [
		'@fabrika/provider-contract@0.0.4',
		'',
		{ dependencies: { '@fabrika/auth-core': '^0.0.4' } },
		'sha512-uy1378G35LnlBH/+crocdSyQmldlgdNk75cP0d7MXdW7HGSN9kGs196iSceYaxaAKL2BccCnRCOCBQ80PgmPjg==',
	],
	'@fabrika/proxy-core': ['@fabrika/proxy-core@0.0.4', '', {
		dependencies: { jose: '^5.9.0', '@fabrika/auth-core': '^0.0.4', '@fabrika/proxy-contract': '^0.0.4' },
	}, 'sha512-yevNVk5KwI4Cv7iIFsh2U9dn28+3b8DH1JbIsYJ0mlnoe3wZxtINdhGK02/HkQLBycxXaSUC1BtMRXMgLpdz2Q=='],
	'@fabrika/proxy-contract': [
		'@fabrika/proxy-contract@0.0.4',
		'',
		{ dependencies: { '@fabrika/auth-core': '^0.0.4' } },
		'sha512-Dmbn6AV4VIu4cfkQqNzIdHNeFv0s7Y19cg5sErHVP8UdKCU2ewqiA+Qg47unXGCZuXhOBNiMnUwPASFPv1epMQ==',
	],
	'@fabrika/engine': [
		'@fabrika/engine@0.0.4',
		'',
		{ dependencies: { '@fabrika/provider-contract': '^0.0.4' } },
		'sha512-YSBYw9tpNO1Lk/axlQZ9Ms+SsylvD5lF95F999Nj1eCsCaee09JYxwE2jiY3VwInQPzeHt58yiiOwCM71/Jdrw==',
	],
	'oblaka-iac': [
		'oblaka-iac@0.0.18',
		'',
		{ dependencies: { 'jsonc-parser': '^3.3.1' } },
		'sha512-v2l15cz9DXTYlrx4W+2vtjtTKMMNoAdIT+/1RBYfBk+nVBnBopkdxXarRUxWA0ndykRdoFxTy8zcXlh0RYmrYw==',
	],
	jose: ['jose@5.10.0', '', {}, 'sha512-s+3Al/p9g32Iq+oqXxkW//7jk2Vig6FF1CFqzVXoTUXt2qz89YWbL+OwS17NFYEvxC35n0FKeGO2LGYSxeM2Gg=='],
	'jsonc-parser': ['jsonc-parser@3.3.1', '', {}, 'sha512-HUgH65KyejrUFPvHFPbqOY0rsFip3Bo5wb4ngvdi1EpCYWUQDC5V+Y7mZws+DLkr4M//zQJoanu1SP+87Dv1oQ=='],
}

export function dependencyFiles(provider: 'cloudflare' | 'zerops'): RepositoryFile[] {
	const name = 'fabrika-generated-application'
	const dependencies = { '@fabrika/auth-core': '0.0.4', jose: '5.10.0', [`@fabrika/provider-${provider}`]: '0.0.4' }
	const included = provider === 'cloudflare'
		? Object.entries(packages).filter(([name]) => name !== '@fabrika/provider-zerops')
		: Object.entries(packages).filter(([name]) =>
			['@fabrika/auth', '@fabrika/auth-core', '@fabrika/provider-zerops', '@fabrika/proxy-contract', '@fabrika/provider-contract', 'jose'].includes(name)
		)
	return [
		{
			path: 'package.json',
			content: `${
				JSON.stringify(
					{ name, private: true, type: 'module', scripts: { build: 'bun .fabrika/build.ts', test: 'bun test src/app.test.ts' }, dependencies },
					null,
					'\t',
				)
			}\n`,
		},
		{
			path: 'bun.lock',
			content: `${
				JSON.stringify(
					{ lockfileVersion: 1, configVersion: 1, workspaces: { '': { name, dependencies } }, packages: Object.fromEntries(included) },
					null,
					'\t',
				)
			}\n`,
		},
		{ path: '.gitignore', content: 'node_modules/\ndist/\nwrangler.jsonc\n.env*\n' },
		{
			path: '.fabrika/build.ts',
			content: `const result = await Bun.build({
	entrypoints: ['./.fabrika/runtime/entry.ts'],
	outdir: './dist',
	naming: 'server.js',
	target: '${provider === 'cloudflare' ? 'browser' : 'bun'}',
})
if (!result.success) throw new Error('Application compilation failed')
`,
		},
	]
}
