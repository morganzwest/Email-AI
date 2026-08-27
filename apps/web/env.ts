/** The only module in the web app permitted to read process.env (manifest 4.1). */
import { WebEnv, parseEnv } from '@mailtriage/contracts';

export const env = parseEnv(WebEnv, process.env);
