/**
 * Target-agnostic vocabulary for capability discovery. A "surface" is anything a user can
 * reach that exposes controls: a page, a tab, a dialog, a window pane. Nothing here knows
 * about Streamlit, WinForms or any specific product, so the same pipeline runs on any app.
 */

export type SurfaceKind = "page" | "tab" | "dialog" | "window";

export interface SurfaceField {
  /** Visible label or placeholder; empty when the control has no name at all. */
  label: string;
  role: string;
  /** text | password | email | number | select | textarea | unknown */
  input_type: string;
  required: boolean;
}

export interface Surface {
  id: string;
  label: string;
  kind: SurfaceKind;
  /** Navigation breadcrumb, e.g. ["订单管理", "新建订单"]. */
  path: string[];
  url: string;
  title: string;
  headings: string[];
  /** Clipped visible text; the planner reads this to know what the surface is for. */
  text: string;
  /** "role: name" strings, deduped, capped. */
  controls: string[];
  fields: SurfaceField[];
  buttons: string[];
  /** Column headers when a table/list is visible. */
  columns: string[][];
  alerts: string[];
  /** How this surface was reached: "entry" or the clicked label. */
  via: string;
  /** True when the surface was reached through navigation (vs. an in-page action). */
  navigable: boolean;
  /**
   * Structural identity of the page (route + title + headings + controls). Two surfaces with the
   * same signature are the same page reached twice, even when the body text differs.
   */
  signature?: string;
}

export interface DiscoveryReport {
  app: string;
  platform: "web" | "desktop";
  started_at: string;
  entry_url: string;
  account: string | null;
  auth: { attempted: boolean; ok: boolean; detail: string };
  surfaces: Surface[];
  /** Reachable candidates that were not turned into surfaces, kept so gaps stay visible. */
  skipped: Array<{ label: string; reason: string }>;
  budget: { max_surfaces: number; elapsed_ms: number; exhausted: boolean };
}

export interface ScanOptions {
  /** How long to wait for a clicked target to render different content. */
  changeTimeoutMs?: number;
  maxSurfaces?: number;
  /** Wall-clock cap for the crawl. */
  budgetMs?: number;
  /** Credentials for a generic login form. */
  credentials?: { username: string; password: string };
}

export interface CapabilityTask {
  surface_id: string;
  surface_label: string;
  /** Web surface URL, carried into the scenario as start_url so the run opens the surface directly. */
  surface_url?: string;
  kind: "happy_path" | "validation" | "search" | "empty_state" | "crud" | "navigation" | "state_transition";
  goal: string;
  expect_hint: string;
}
