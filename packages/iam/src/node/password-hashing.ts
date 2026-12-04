import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type PasswordHashingRuntime, PBKDF2_SHA256_MAX_STORED_ITERATIONS, wasmArgon2idEngine } from '../password-crypto'

/**
 * The process's password hashing: the Argon2 WebAssembly module the Worker runs, compiled here from the package's file
 * on the first derivation (Bun, unlike workerd, compiles WebAssembly at run time). Bun's WebCrypto derives any stored
 * PBKDF2 count.
 */
export const BUN_PASSWORD_HASHING: PasswordHashingRuntime = {
	argon2id: wasmArgon2idEngine(() =>
		new WebAssembly.Instance(new WebAssembly.Module(readFileSync(fileURLToPath(import.meta.resolve('@phi-ag/argon2/argon2.wasm')))))
	),
	pbkdf2MaxIterations: PBKDF2_SHA256_MAX_STORED_ITERATIONS,
}
