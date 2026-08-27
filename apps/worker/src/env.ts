/** The only module in the worker permitted to read process.env (manifest 4.1). */
import { WorkerEnv, parseEnv } from '@mailtriage/contracts';

export const env = parseEnv(WorkerEnv, process.env);
