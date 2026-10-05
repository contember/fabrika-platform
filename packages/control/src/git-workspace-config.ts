export function gitWorkspaceNamespaces(raw: string | undefined): readonly string[] | undefined {
	if (raw === undefined) return undefined
	const value: unknown = JSON.parse(raw)
	if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
		throw new Error('Git workspace namespace allowlist must be a nonempty JSON string array')
	}
	const names = value.map((entry: unknown) => {
		if (typeof entry !== 'string' || entry.trim() !== entry || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(entry)) {
			throw new Error('invalid Git workspace namespace')
		}
		return entry
	})
	if (new Set(names).size !== names.length) throw new Error('duplicate Git workspace namespace')
	return names
}
