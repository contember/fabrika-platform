import type { KeyGrant, PermissionEntry } from '@fabrika/auth-core'
import { prop } from './json'

export function canonicalAuthorityValue(value: unknown): string {
	if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
		return JSON.stringify(value)
	}
	if (Array.isArray(value)) return `[${value.map((entry: unknown) => canonicalAuthorityValue(entry)).join(',')}]`
	if (typeof value === 'object' && value !== null) {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalAuthorityValue(prop(value, key))}`).join(',')}}`
	}
	throw new Error('Invalid authority value')
}

export function canonicalAuthorityPermissions(permissions: readonly KeyGrant[]): Pick<PermissionEntry, 'action' | 'scope'>[] {
	return permissions.map((entry) => ({ action: entry.action, scope: entry.scope ?? null }))
		.sort(compareAuthorityValues)
}

export function compareAuthorityValues(left: unknown, right: unknown): number {
	const leftValue = canonicalAuthorityValue(left)
	const rightValue = canonicalAuthorityValue(right)
	if (leftValue < rightValue) return -1
	if (leftValue > rightValue) return 1
	return 0
}

export function authorityPermissionEntries(permissions: readonly KeyGrant[]): PermissionEntry[] {
	return permissions.map((permission) => ({ action: permission.action, scope: permission.scope ?? null, source: 'grant' }))
}
