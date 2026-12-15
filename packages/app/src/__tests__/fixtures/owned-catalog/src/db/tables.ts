// The other runtime framework's own schema module: no table policies, and nothing the contract reader could read.

export const tables = ['products'].map((name) => ({ name, columns: ['sku', 'name', 'price'] }))
