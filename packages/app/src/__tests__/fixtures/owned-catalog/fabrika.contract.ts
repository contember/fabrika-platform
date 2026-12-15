// An application on another runtime framework that owns its database (ADR-0098): its contract declares the surface and
// the access, and exports its products to the shop. Its own tables and migrations sit beside it and are never read.

import { defineContract } from '@fabrika/app/contract'
import { z } from 'zod/v4'

export const BySku = z.strictObject({ sku: z.string().min(1).max(64) })
export const Product = z.strictObject({ sku: z.string(), name: z.string(), price: z.int().nonnegative() })

export const contract = defineContract({
	app: 'catalog',
	database: 'owned',
	dimensions: { catalog: {} },
	actions: {
		'catalog.product.read': 'Read the products',
		'catalog.product.write': 'Edit the products',
	},
	roles: {
		reader: { grants: ['catalog.product.read'] },
		editor: { grants: ['catalog.product.read', 'catalog.product.write'] },
	},
}, (c) => ({
	api: c.rpc('/api', { callers: ['human'] }, {
		products: {
			get: c.query({ input: BySku, output: z.nullable(Product), access: { action: 'catalog.product.read', app: true } }),
			rename: c.mutation({
				input: z.strictObject({ sku: z.string(), name: z.string() }),
				output: Product,
				access: { action: 'catalog.product.write', app: true },
			}),
		},
	}),
	health: c.health('/health'),
	exports: {
		products: c.export({
			version: 1,
			consumers: ['shop'],
			audience: 'any consumer user',
			procedures: {
				get: c.query({ input: BySku, output: z.nullable(Product), access: { action: 'catalog.product.read', over: 'catalog' } }),
			},
		}),
	},
}))
