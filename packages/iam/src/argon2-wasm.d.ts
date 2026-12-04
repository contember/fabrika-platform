// The Argon2 WebAssembly module as wrangler bundles it: a `.wasm` import is a compiled `WebAssembly.Module` (wrangler's
// default `CompiledWasm` rule), because workerd refuses to compile WebAssembly from bytes at run time.
declare module '@phi-ag/argon2/argon2.wasm' {
	const argon2: WebAssembly.Module
	export default argon2
}
