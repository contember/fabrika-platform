// The types of a JSON column whose policy declares a schema, pinned: tsc fails when one drifts. A read is the schema's
// output, a write its input, each `null` where the column is nullable; no condition or order names the column.

import type { z } from 'zod/v4'
import type { ConditionTuple } from '../description'
import type { DbIndex, OrderTerm, RowOf, TableInsert, Tables, TableUpdate } from '../tables'
import type { jsonSchemaTables, ProjectSettings } from './fixtures/json-schema'
import type { DB, sqliteTables } from './fixtures/sqlite-layer'

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

type Policies = typeof jsonSchemaTables extends Tables<DB, infer P> ? P : never
type Row = RowOf<typeof jsonSchemaTables, 'projects'>
type Indexed = DbIndex<DB, Policies>['tables']['projects']

export type JsonSchemaTypes = [
	Expect<Equal<Row['settings'], z.output<typeof ProjectSettings> | null>>,
	Expect<Equal<Row['name'], string>>,
	Expect<Equal<TableInsert<typeof jsonSchemaTables, 'projects'>['settings'], z.input<typeof ProjectSettings> | null | undefined>>,
	Expect<Equal<TableUpdate<typeof jsonSchemaTables, 'projects'>['settings'], z.input<typeof ProjectSettings> | null | undefined>>,
	Expect<Equal<Indexed['insert']['settings'], z.input<typeof ProjectSettings> | null | undefined>>,
	// A declared column stays out of a condition and an order, as an undeclared one (read as `unknown`) does.
	Expect<Equal<Extract<ConditionTuple<Row>[0], 'settings'>, never>>,
	Expect<Equal<Extract<OrderTerm<Row>[0], 'settings'>, never>>,
	Expect<Equal<Extract<ConditionTuple<Row>[0], 'name'>, 'name'>>,
	Expect<Equal<Extract<OrderTerm<Row>[0], 'rank'>, 'rank'>>,
	// Without a declaration the column reads `unknown`, and the row keeps its form.
	Expect<Equal<RowOf<typeof sqliteTables, 'projects'>['settings'], unknown>>,
	Expect<Equal<Extract<ConditionTuple<RowOf<typeof sqliteTables, 'projects'>>[0], 'settings'>, never>>,
]
