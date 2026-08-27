/**
 * A JSON value, structurally identical to the shape the Postgres driver accepts
 * for jsonb parameters.
 *
 * Exists so that writing a jsonb column is a parse rather than a cast: values
 * that reach a database column through this helper are known to be
 * serialisable, and a Date or a function in an audit payload fails loudly here
 * rather than silently becoming null in the row.
 */
import { z } from 'zod';

export type JsonValue =
  | null
  | string
  | number
  | boolean
  | JsonValue[]
  | { [key: string]: JsonValue | undefined };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.string(),
    z.number(),
    z.boolean(),
    z.array(JsonValueSchema),
    z.record(JsonValueSchema),
  ]),
);

/** Parses an arbitrary value into a JSON value, throwing when it cannot be one. */
export function toJson(value: unknown): JsonValue {
  const parsed = JsonValueSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Value is not JSON-serialisable: ${parsed.error.issues[0]?.path.join('.') ?? 'root'}`,
    );
  }
  return parsed.data;
}

/** The same, but tolerant: unusable input becomes null rather than throwing. */
export function toJsonOrNull(value: unknown): JsonValue {
  const parsed = JsonValueSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
