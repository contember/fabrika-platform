// `FABRIKA_IAM_AUDIT_EXPORT`: the sink a long-running IAM exports its audit records to (ADR-0094), as the installation
// names it. Absent or empty: no export. Parsed once at boot; a value of another form fails the boot.
//
//   {"kind":"cloudwatch","region":"eu-central-1","logGroup":"/fabrika/audit/iam","logStream":"export"}
//   {"kind":"s3","region":"eu-central-1","bucket":"fabrika-audit-123456789012","prefix":"iam/"}
//
// The credentials are the ECS task role's (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`); the sink names no key.

import { CONTAINER_CREDENTIALS_VARIABLE, containerCredentials, isContainerCredentialsPath } from '@fabrika/aws-signing'
import { z } from 'zod'
import type { AuditSink } from '../../audit-export/exporter'
import { CloudWatchAuditSink } from './cloudwatch'
import { S3AuditSink } from './s3'

export const IAM_AUDIT_EXPORT_VARIABLE = 'FABRIKA_IAM_AUDIT_EXPORT'

const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/
/** CloudWatch's own forms, narrowed to characters that need no escaping anywhere they are shown. */
const LOG_GROUP = /^[A-Za-z0-9_\-/.]{1,512}$/
const LOG_STREAM = /^[A-Za-z0-9_\-/.]{1,512}$/
/** A bucket name that addresses as a virtual host under TLS: no dots. */
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
/** Up to four path segments, each ending with `/`; the key's characters are ones the signer takes unescaped. */
const PREFIX = /^(?:[A-Za-z0-9_-]{1,64}\/){1,4}$/

const exportConfig = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('cloudwatch'),
		region: z.string().regex(REGION),
		logGroup: z.string().regex(LOG_GROUP),
		logStream: z.string().regex(LOG_STREAM),
	}).strict(),
	z.object({
		kind: z.literal('s3'),
		region: z.string().regex(REGION),
		bucket: z.string().regex(BUCKET),
		prefix: z.string().regex(PREFIX),
	}).strict(),
])

export type AuditExportConfig = z.infer<typeof exportConfig> & { readonly credentialsPath: string }

/** The configured sink, or null for none. Never quotes the value: an error names what is wrong with it. */
export function parseAuditExportConfig(source: Record<string, string | undefined>): AuditExportConfig | null {
	const raw = (source[IAM_AUDIT_EXPORT_VARIABLE] ?? '').trim()
	if (raw === '') return null
	let json: unknown
	try {
		json = JSON.parse(raw)
	} catch {
		throw new Error(`${IAM_AUDIT_EXPORT_VARIABLE} is not JSON`)
	}
	const parsed = exportConfig.safeParse(json)
	if (!parsed.success) {
		const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || 'kind'))].join(', ')
		throw new Error(`${IAM_AUDIT_EXPORT_VARIABLE} is of another form (${fields})`)
	}
	const credentialsPath = source[CONTAINER_CREDENTIALS_VARIABLE] ?? ''
	if (!isContainerCredentialsPath(credentialsPath)) {
		throw new Error(`${IAM_AUDIT_EXPORT_VARIABLE} needs the task role's credentials (${CONTAINER_CREDENTIALS_VARIABLE})`)
	}
	return { ...parsed.data, credentialsPath }
}

/** The sink the configuration names. */
export function auditSinkOf(config: AuditExportConfig): AuditSink {
	const credentials = containerCredentials(config.credentialsPath)
	switch (config.kind) {
		case 'cloudwatch':
			return new CloudWatchAuditSink({ region: config.region, logGroup: config.logGroup, logStream: config.logStream, credentials })
		case 's3':
			return new S3AuditSink({ region: config.region, bucket: config.bucket, prefix: config.prefix, credentials })
	}
}
