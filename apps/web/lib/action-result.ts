/** The single shape every Server Action returns (manifest 12.2). */
import type { AppErrorCode } from '@mailtriage/contracts';

export type ActionResult<T = undefined> =
  | ({ ok: true } & (T extends undefined ? { data?: undefined } : { data: T }))
  | { ok: false; error: AppErrorCode; detail?: string };

export function ok(): ActionResult;
export function ok<T>(data: T): ActionResult<T>;
export function ok<T>(data?: T): ActionResult<T> {
  return { ok: true, data } as ActionResult<T>;
}

export function fail<T = undefined>(error: AppErrorCode, detail?: string): ActionResult<T> {
  return detail === undefined ? { ok: false, error } : { ok: false, error, detail };
}
