/**
 * `?raw` text imports, which Vite (and so vitest) resolves to the file's contents.
 * Used by the live-engine checks to run the real migration files instead of a copy.
 */
declare module '*?raw' {
  const content: string;
  export default content;
}
