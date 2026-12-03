import type * as C2paSdk from '@contentauth/c2pa-web';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// Node's compiled WebAssembly module is an opaque SDK input. Avoid introducing
// browser DOM globals into the main process TypeScript project.
const wasmCompiler = Reflect.get(globalThis, 'WebAssembly') as { compile(bytes: Uint8Array): Promise<object> };
interface InitializationDeps {
  readonly readWasm?: () => Promise<Uint8Array>;
  readonly loadSdk?: () => Promise<typeof C2paSdk>;
}
/** Resource/import/compile/startup failures say nothing about an asset's support. */
export async function initializeC2pa(deps: InitializationDeps = {}) {
  try {
    const wasmBytes = await (deps.readWasm?.() ??
      readFile(createRequire(import.meta.url).resolve('@contentauth/c2pa-web/resources/c2pa.wasm')));
    const wasm = await wasmCompiler.compile(wasmBytes);
    const api = await (deps.loadSdk?.() ?? import('@contentauth/c2pa-web'));
    const sdk = await api.createC2pa({ wasmSrc: wasm });
    return { sdk, Reader: api.Reader, Context: api.Context };
  } catch {
    return null;
  }
}
