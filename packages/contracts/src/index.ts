/**
 * The shared barrel. Safe to import from a browser bundle: everything here is
 * types, schemas and pure functions.
 *
 * Node-only code lives behind explicit subpaths so a client component cannot
 * pull it in by accident. See @mailtriage/contracts/crypto.
 */
export * from './constants.ts';
export * from './domain.ts';
export * from './edit-distance.ts';
export * from './errors.ts';
export * from './json.ts';
export * from './llm.ts';
export * from './queue.ts';
export * from './style.ts';
export { SharedEnv, WebEnv, WorkerEnv, parseEnv } from './env.ts';
