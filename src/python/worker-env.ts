// Pyodide 314 refuses to start in a "classic" Web Worker, detecting one by
// calling importScripts("data:…"). pycode must use a classic worker
// (Chrome forbids module workers on pages opened from disk), and it hands
// Pyodide all its code directly, so the check isn't needed: make it fail.
const original = (self as any).importScripts;
(self as any).importScripts = function (...urls: string[]) {
  if (urls.length === 1 && /^data:text\/javascript,?$/.test(String(urls[0]))) throw new TypeError('module worker');
  return original.apply(self, urls);
};
export {};
