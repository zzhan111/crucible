/** 一个工件节点,对应 Contract fields 的一行 */
export interface ArtifactNode {
  [fieldName: string]: unknown;
}

/** 完整工件 = 节点序列 */
export interface Artifact {
  family: 'sequence' | 'table' | 'brief' | 'roster' | 'financial';
  nodes: ArtifactNode[];
  metadata?: {
    day?: number;
    daily_available_minutes?: number;
    budget?: { min: number; max: number };
    // P4.3 财务尽调 vertical 元数据
    fiscal_year?: number;
    currency?: string;
    audit_status?: 'audited' | 'reviewed' | 'unaudited';
    company?: string;
    // Live Env v1: constraint_update 事件写入的运行时阈值覆盖。
    // Scorer 评估硬约束时优先读这里,fallback 到 contract 原阈值。
    // env 关闭时此字段 undefined,行为等同 P3.5。
    runtime_overrides?: Record<string, unknown>;
  };
}

/** 硬约束违规 */
export interface Violation {
  constraint_id: string;
  severity: 'hard' | 'soft';
  message: string;
  location: {
    node_index?: number;
    node_index_end?: number;
    field?: string;
  };
  fix_hint?: string;
  /**
   * 结构化的违规 token(如互斥的两个 state、重复的 state),供 Critic 等消费方直接读取,
   * 不必从 message 文案里解析。旧谓词可不填,消费方需回退到 message。
   */
  tokens?: string[];
}

/** 确定性谓词:纯函数,artifact → violations */
export type Predicate = (artifact: Artifact) => Violation[];

// 谓词工厂与注册表见 src/contract/compiler.ts(PredicateFactory / registerPredicate)。
