import { z } from "zod";

/**
 * Requirement traceability (testing-gaps P1-6).
 *
 * A scenario's `goal` is prose for the model, not an identifier anyone can join against a spec.
 * `requirements` are ids; this file defines the register they point at.
 */

export const RequirementIdSchema = z
  .string()
  .min(3)
  .regex(/^REQ-[A-Za-z0-9._-]+$/, "需求 id 形如 REQ-001 / REQ-checkout.idempotent");

export const RequirementSchema = z.object({
  id: RequirementIdSchema,
  title: z.string().min(1),
  priority: z.enum(["P0", "P1", "P2"]).default("P1"),
  /** Free text: a name or a team. Kept as a string so this file does not become an HR system. */
  owner: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
});

export type Requirement = z.infer<typeof RequirementSchema>;

export const RequirementsConfigSchema = z
  .object({
    version: z.literal(1),
    requirements: z.array(RequirementSchema).default([]),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    for (const requirement of config.requirements) {
      if (seen.has(requirement.id)) {
        // Two entries for one id make the coverage matrix ambiguous: which title, which owner?
        ctx.addIssue({ code: "custom", path: ["requirements"], message: `需求 id 重复：${requirement.id}` });
      }
      seen.add(requirement.id);
    }
  });

export type RequirementsConfig = z.infer<typeof RequirementsConfigSchema>;

export const DEFAULT_REQUIREMENTS_CONFIG: RequirementsConfig = RequirementsConfigSchema.parse({ version: 1 });
