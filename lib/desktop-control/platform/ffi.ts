// Minimal structural types for the koffi FFI module. Loading is lazy so this
// module can be imported on every platform (and in tests with injected FFI).

import { createRequire } from "node:module";

// koffi functions accept heterogeneous out-parameters and return values.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type KoffiFn = (...args: any[]) => any;

export interface KoffiLibrary {
  func(name: string, ret?: unknown, args?: readonly unknown[]): KoffiFn;
}

export interface KoffiLike {
  load(path: string): KoffiLibrary;
  struct(name: string, definition: Record<string, unknown>): unknown;
}

const structCache = new WeakMap<object, Map<string, unknown>>();

export function defineStruct(
  ffi: KoffiLike,
  name: string,
  definition: Record<string, unknown>,
): unknown {
  let byName = structCache.get(ffi);
  if (!byName) {
    byName = new Map();
    structCache.set(ffi, byName);
  }
  if (byName.has(name)) return byName.get(name);
  const defined = ffi.struct(name, definition);
  byName.set(name, defined);
  return defined;
}

export function loadKoffi(): KoffiLike {
  const require = createRequire(import.meta.url);
  return require("koffi") as KoffiLike;
}
