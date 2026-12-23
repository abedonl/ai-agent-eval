export type GateLevel = "hard" | "soft" | "conditional";
export type ProbeStatus = "pass" | "fail" | "limited" | "skipped" | "blocked";

export interface ProbeResult {
  id: string;
  name: string;
  level: GateLevel;
  status: ProbeStatus;
  evidence: Record<string, unknown>;
  notes: string[];
}

export interface ProbeSummary {
  total: number;
  pass: number;
  fail: number;
  limited: number;
  blocked: number;
  skipped: number;
  hard_failures: string[];
  passed: boolean;
}

export interface ProbeReport {
  schema_version: 1;
  generated_at: string;
  app_id: string;
  desktop_strategy: string;
  model: Record<string, unknown>;
  harness_version: string;
  framework_prompt_hash: string;
  computer_use: Record<string, unknown>;
  framework_prompt_inputs: string[];
  probes: ProbeResult[];
  summary: ProbeSummary;
  passed: boolean;
}
