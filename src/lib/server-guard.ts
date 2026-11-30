/** Throws if a server-only module is ever bundled for the browser. */
if (typeof window !== "undefined") {
  throw new Error("This module is server-only and must never be imported by client code.");
}
export {};
