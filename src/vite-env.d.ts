/// <reference types="vite/client" />
declare module 'virtual:pycode-assets' {
  export const pyodideVersion: string;
  export const lock: { info: Record<string, string>; packages: Record<string, { name: string; version: string; file_name: string; imports?: string[]; depends?: string[] }> };
  export const files: Record<string, { gz: boolean; url?: string; load?: () => Promise<string> }>;
  export const pypiFiles: string[];
}
declare module 'virtual:pycode-asset/*' {
  const b64: string;
  export default b64;
}
declare module 'pyodide/pyodide.asm.mjs' {
  const create: (opts?: unknown) => Promise<unknown>;
  export default create;
}
declare module '*.py?raw' {
  const src: string;
  export default src;
}
