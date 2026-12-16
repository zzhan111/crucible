import type { Artifact, ArtifactNode } from '../predicates/types.js';
import type { ArtifactPatch } from './types.js';

/**
 * applyPatches: 应用一轮 patches 到 artifact,返回新 artifact(不改原对象)。
 *
 * Critic 基于原 artifact 生成同一轮所有 patch,所以每个 index / after_index 都指向原数组。
 * 任何改变数组长度的操作(delete / insert)若立即生效,都会让同轮后续 patch 的索引错位。
 * 策略:
 * 1. 先按顺序执行不改长度的 replace / update_field(索引稳定)。
 * 2. 再一次性重建数组:跳过被 delete 的原索引,并把 insert 放到其 after_index 原节点之后
 *    (after_index < 0 插到开头,超出末尾的追加到结尾;同一 after_index 的多个 insert 保持 patch 顺序)。
 */
export function applyPatches(artifact: Artifact, patches: ArtifactPatch[]): Artifact {
  const nodes = [...artifact.nodes];
  const n = nodes.length;
  const deleted = new Set<number>();
  // key: 规范化后的 after_index(-1..n-1)
  const insertsAfter = new Map<number, ArtifactNode[]>();

  for (const patch of patches) {
    switch (patch.type) {
      case 'replace':
        if (patch.index >= 0 && patch.index < n) nodes[patch.index] = patch.node;
        break;
      case 'update_field':
        if (patch.index >= 0 && patch.index < n) {
          nodes[patch.index] = { ...nodes[patch.index], [patch.field]: patch.value };
        }
        break;
      case 'delete':
        deleted.add(patch.index);
        break;
      case 'insert': {
        const key = Math.min(Math.max(patch.after_index, -1), n - 1);
        const list = insertsAfter.get(key);
        if (list) list.push(patch.node);
        else insertsAfter.set(key, [patch.node]);
        break;
      }
    }
  }

  if (deleted.size === 0 && insertsAfter.size === 0) return { ...artifact, nodes };

  const result: ArtifactNode[] = [...(insertsAfter.get(-1) ?? [])];
  for (let i = 0; i < n; i++) {
    if (!deleted.has(i)) result.push(nodes[i]);
    const inserted = insertsAfter.get(i);
    if (inserted) result.push(...inserted);
  }

  return { ...artifact, nodes: result };
}
