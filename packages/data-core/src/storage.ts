import { stableIdSchema } from '@fabrika/data-contract'

export type DataModelErrorCode = 'invalid-definition' | 'invalid-value' | 'incompatible-storage' | 'migration-required'

export class DataModelError extends Error {
	constructor(readonly code: DataModelErrorCode) {
		super(code)
		this.name = 'DataModelError'
	}
}

export function canonicalStorageId(value: string): string {
	if (!stableIdSchema.safeParse(value).success || value !== value.toLowerCase()) {
		throw new DataModelError('incompatible-storage')
	}
	return value.replaceAll('-', '')
}

export function tableName(entityId: string): string {
	return `e_${canonicalStorageId(entityId)}`
}

export function columnName(fieldId: string): string {
	return `f_${canonicalStorageId(fieldId)}`
}

export function relationName(relationId: string): string {
	return `r_${canonicalStorageId(relationId)}`
}
