// Types for scripts/migrate.mjs, so the TypeScript test setup can import it.
export function migrate(
  connectionString: string,
  options?: { dir?: string; log?: (message: string) => void },
): Promise<number>;
