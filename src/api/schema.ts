import { z } from "zod";

/**
 * API contract case schemas (testing-gaps P1-1).
 *
 * Kept in their own module with no runtime imports: `persona/schema.ts` needs `ApiCaseSchema`,
 * and pulling the executor in would close a module cycle (schema → contract → oracle → schema).
 * Validation belongs here; sending requests belongs in `contract.ts`.
 *
 * A `steps` script drives the interface through a browser; an `api` case talks to the backend
 * directly. That covers what the UI cannot show — the 4xx/5xx matrix, the response contract,
 * and idempotency — without a model in the loop, so the same case yields the same verdict.
 *
 * Deliberately small: one request, its accepted statuses, field checks, an optional JSON Schema
 * subset and an optional duplicate-send probe. Anything richer (auth flows, multipart uploads,
 * chained requests) belongs in fixtures or a hand-written script, not in a second DSL.
 */

const JsonPath = z.string().min(1).refine((value) => value.startsWith("$"), {
  message: "json path 必须以 $ 开头",
});

/** Same comparison vocabulary as the `http_json` expect, so one response reads one way. */
export const ApiJsonCheckSchema = z
  .object({
    path: JsonPath,
    eq: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    gte: z.number().optional(),
    lte: z.number().optional(),
    length_eq: z.number().int().nonnegative().optional(),
    exists: z.boolean().optional(),
  })
  .refine(
    (value) => value.eq !== undefined || value.gte !== undefined || value.lte !== undefined
      || value.length_eq !== undefined || value.exists !== undefined,
    { message: "字段断言至少要填一项比较条件" },
  );
export type ApiJsonCheck = z.infer<typeof ApiJsonCheckSchema>;

/**
 * A JSON Schema *subset*, not a full implementation: type / required / properties / items /
 * enum / array bounds. Those cover the response contracts in this repo; anything else would
 * need a real validator dependency, and a half-implemented `$ref` would be worse than none.
 */
export interface JsonSchemaSubset {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null"
    | Array<"object" | "array" | "string" | "number" | "integer" | "boolean" | "null">;
  required?: string[];
  properties?: Record<string, JsonSchemaSubset>;
  items?: JsonSchemaSubset;
  enum?: unknown[];
  min_items?: number;
  max_items?: number;
}

const JsonTypeSchema = z.enum(["object", "array", "string", "number", "integer", "boolean", "null"]);

export const JsonSchemaSubsetSchema: z.ZodType<JsonSchemaSubset> = z.lazy(() =>
  z
    .object({
      type: z.union([JsonTypeSchema, z.array(JsonTypeSchema).min(1)]).optional(),
      required: z.array(z.string().min(1)).min(1).optional(),
      properties: z.record(z.string(), JsonSchemaSubsetSchema).optional(),
      items: JsonSchemaSubsetSchema.optional(),
      enum: z.array(z.unknown()).min(1).optional(),
      min_items: z.number().int().nonnegative().optional(),
      max_items: z.number().int().nonnegative().optional(),
    })
    .refine(
      (value) => Boolean(
        value.type
        || value.items
        || (value.required && value.required.length > 0)
        || (value.properties && Object.keys(value.properties).length > 0)
        || (value.enum && value.enum.length > 0)
        || value.min_items !== undefined
        || value.max_items !== undefined,
      ),
      { message: "schema 至少声明一项约束" },
    ),
);

export const ApiMethodSchema = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
export type ApiMethod = z.infer<typeof ApiMethodSchema>;

/**
 * The duplicate-send probe. A second identical request must not create a second resource:
 * `same_paths` compare the two responses field by field, `count` compares the resource count
 * before the first send with the count after the second, so "201 twice, same id" is not enough
 * on its own if the backend also appended a shadow row.
 */
export const ApiIdempotencySchema = z.object({
  expect_status: z.array(z.number().int()).min(1).optional(),
  same_paths: z.array(JsonPath).default([]),
  count: z
    .object({
      method: ApiMethodSchema.default("GET"),
      url: z.string().min(1),
      json_path: JsonPath,
      /** Expected change after two identical sends; 1 means "exactly one resource exists". */
      delta: z.number().default(1),
    })
    .optional(),
});
export type ApiIdempotency = z.infer<typeof ApiIdempotencySchema>;

export const ApiCaseSchema = z.object({
  id: z.string().min(1),
  request: z.object({
    method: ApiMethodSchema.default("GET"),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).default({}),
    /** Object/array is sent as JSON; a string is sent verbatim. */
    body: z.unknown().optional(),
    timeout_ms: z.number().int().positive().max(120_000).default(15_000),
  }),
  expect: z.object({
    status: z.union([z.number().int(), z.array(z.number().int()).min(1)]),
    /** Substring matches on response headers, case-insensitive name. */
    headers: z.record(z.string(), z.string()).default({}),
    json: z.array(ApiJsonCheckSchema).default([]),
    schema: JsonSchemaSubsetSchema.optional(),
  }),
  idempotency: ApiIdempotencySchema.optional(),
  tags: z.array(z.string()).default([]),
});
export type ApiCase = z.infer<typeof ApiCaseSchema>;

/** Duplicate ids make evidence ambiguous; refuse them at load time. */
export function duplicateCaseIds(cases: ApiCase[]): string[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const item of cases) {
    if (seen.has(item.id)) duplicated.add(item.id);
    seen.add(item.id);
  }
  return [...duplicated];
}
