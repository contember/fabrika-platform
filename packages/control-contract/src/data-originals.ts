// What a move into the data jurisdiction left outside it, and its erasure for good (ADR-0113 §5): the dry run a person
// approves by its digest, and the erasure's record.

import { z } from 'zod'

/** The digest of a `DataOriginalsPlan`: SHA-256 hex. */
export const ORIGINALS_DIGEST_PATTERN = /^[0-9a-f]{64}$/

export const eraseDataOriginalsInputSchema = z.object({
	appId: z.string().min(1),
	env: z.string().min(1),
	digest: z.string().regex(ORIGINALS_DIGEST_PATTERN),
}).strict()

export type EraseDataOriginalsInput = z.infer<typeof eraseDataOriginalsInputSchema>

/** Files named one by one in a plan; the rest are counted. */
export const LISTED_MISSING_FILES = 50

/** One object outside the jurisdiction: its tables with every row counted. */
export interface DataOriginalObject {
	readonly name: string
	/** The move copied this object. `false` for one an earlier restore or import had left aside, which nothing copied. */
	readonly copied: boolean
	/** It holds nothing any more, so the erasure passes it over. */
	readonly empty: boolean
	readonly sizeBytes: number
	readonly rows: number
	readonly tables: readonly { readonly name: string; readonly rows: number }[]
	/** What it holds beside its tables: entries of its key-value store. */
	readonly entries: number
}

export interface DataOriginalBucket {
	readonly name: string
	/** Where the provider reports it. */
	readonly location: string
	readonly files: number
	readonly bytes: number
	/** Application files the bucket in the jurisdiction does not hold in the same size: deleted there since the move. */
	readonly missing: number
	/** The first `LISTED_MISSING_FILES` of them. */
	readonly missingKeys: readonly string[]
}

/** What an erasure deletes, and the copy it leaves. Control answers one only while every check of an erasure passes. */
export interface DataOriginalsPlan {
	/** Over everything the erasure deletes; an erasure names it and deletes nothing once it changed. */
	readonly digest: string
	/** The move's data operation. */
	readonly moveId: string
	readonly jurisdiction: string
	readonly objects: readonly DataOriginalObject[]
	/** `null` once the old bucket is gone. */
	readonly bucket: DataOriginalBucket | null
	/** What serves the environment, which an erasure cannot reach, and its newest succeeded backup. */
	readonly serving: {
		readonly object: string
		readonly bucket: string
		readonly backupId: string
		readonly backupAt: number
		/** The rows that backup holds; `null` when it recorded none. Far fewer than the original's ask for a look. */
		readonly rows: number | null
	}
}

export interface DataOriginalsErasureDto {
	readonly id: string
	readonly moveId: string
	readonly digest: string
	readonly state: 'running' | 'succeeded' | 'failed'
	readonly step: 'objects' | 'bucket'
	/** A code once it failed: what it would delete changed, or a person stopped it. */
	readonly errorCode: string | null
	/** Why the newest pass could not go on; the next one tries again. */
	readonly waitingCode: string | null
	readonly filesDeleted: number
	readonly actor: string
	readonly createdAt: number
	readonly updatedAt: number
	readonly finishedAt: number | null
}

/** `plan`, or why there is none (`refusal`), and the environment's newest erasure. */
export interface DataOriginalsDto {
	readonly appId: string
	readonly env: string
	readonly plan: DataOriginalsPlan | null
	readonly refusal: { readonly code: string; readonly message: string } | null
	readonly erasure: DataOriginalsErasureDto | null
}
