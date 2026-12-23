import { getLiveBehavior } from "../src/tree/live.ts";
import { behaviorLayout } from "../src/admin/public/behavior-flow.js";

const apps = process.argv.slice(2);
for (const app of apps) {
  const started = Date.now();
  const live = await getLiveBehavior(app);
  const ms = Date.now() - started;
  const byId = new Map(live.nodes.map((node) => [node.id, node]));
  const kids = new Map<string, number>();
  for (const node of live.nodes) {
    if (!node.parent_id || !byId.has(node.parent_id)) continue;
    kids.set(node.parent_id, (kids.get(node.parent_id) ?? 0) + 1);
  }
  const root = live.nodes.find((node) => !node.parent_id);
  const branchPoints = live.nodes.filter((node) => (kids.get(node.id) ?? 0) > 1);
  const { placed, width, height } = behaviorLayout(live.nodes);
  const rows = new Map<number, number[]>();
  for (const item of placed) {
    const key = Math.round(item.y);
    rows.set(key, [...(rows.get(key) ?? []), item.x]);
  }
  console.log(`\n=== ${app} ===`);
  console.log(`耗时 ${ms}ms · 运行 ${live.merged_runs} · 节点 ${live.nodes.length} · 状态 ${live.status}`);
  console.log(`根节点: ${root?.label} (id=${root?.id}) 子分支 ${kids.get(root?.id ?? "") ?? 0}`);
  console.log(`分叉点 ${branchPoints.length} 个，最大分叉度 ${Math.max(0, ...branchPoints.map((n) => kids.get(n.id) ?? 0))}`);
  console.log(`画布 ${Math.round(width)}×${Math.round(height)} · 行数 ${rows.size}`);
  console.log(`根的直接子节点: ${live.nodes.filter((n) => n.parent_id === root?.id).map((n) => n.label).join(" | ")}`);
  const sample = branchPoints.slice(0, 3).map((n) => `${n.label} → ${live.nodes.filter((c) => c.parent_id === n.id).map((c) => c.label).join(" / ")}`);
  console.log(`分叉样例: ${sample.join("\n           ")}`);
}
