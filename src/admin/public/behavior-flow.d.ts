export const BH_NODE_W: number;
export const BH_NODE_H: number;
export const BH_ROW_H: number;
export const BH_COL_W: number;
export const BH_PAD_X: number;
export const BH_TITLE_FS: number;
export const BH_CODE_FS: number;
export const BH_TEXT_W: number;

export interface BehaviorLayoutNode {
  id: string;
  parent_id: string | null;
  [key: string]: unknown;
}

export interface BehaviorPlaced<T extends BehaviorLayoutNode> {
  node: T;
  x: number;
  y: number;
}

export function behaviorLayout<T extends BehaviorLayoutNode>(nodes: T[]): {
  placed: BehaviorPlaced<T>[];
  width: number;
  height: number;
};
