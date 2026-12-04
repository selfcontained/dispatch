export const OWNED_MARKER_KEY: RegExp;
export function configureChildEnvironment(next: {
  prefixes: string[];
  keys: string[];
}): void;
export function childProcessEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
