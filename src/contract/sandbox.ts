import type { Artifact, Violation } from '../predicates/types.js';
import * as vm from 'node:vm';
import { createRequire } from 'node:module';

/**
 * code_predicate 沙箱(P2 §2.1)。
 *
 * 用 isolated-vm 隔离执行 Contract 的 code_predicate.impl 字符串。
 * impl 是一段 JS 代码,接收 artifact 参数,返回 Violation[]。
 *
 * 安全限制:
 * - 内存上限 128MB
 * - 执行超时 1000ms
 * - 无 require/import/fs/network(isolate 默认无全局 API)
 *
 * 降级: 若 isolated-vm 不可用,降级到 Node 内置 vm 模块(隔离性弱,但有超时)。
 *
 * 注:本项目是 ESM("type":"module"),不能用 require。isolated-vm 是可选 CJS 依赖,
 * 用 createRequire 动态加载(不可用时降级 vm);node:vm 用 ESM import。
 */

const MEMORY_LIMIT = 128; // MB
const TIMEOUT_MS = 1000; // 执行超时
const esmRequire = createRequire(import.meta.url);

export type SandboxBackend = 'isolated-vm' | 'vm' | 'none';

/** 沙箱执行失败(抛错 / 超时 / 返回非数组)时产出的硬违规 constraint_id */
export const SANDBOX_ERROR_CONSTRAINT_ID = 'code_predicate_sandbox_error';

// 进程内缓存:后端探测只做一次,避免每次评分都 require + 抛接异常
let cachedBackend: SandboxBackend | undefined;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let ivmModule: any;

/** 检测可用后端(结果进程内缓存) */
export function detectSandboxBackend(): SandboxBackend {
  if (cachedBackend) return cachedBackend;
  try {
    ivmModule = esmRequire('isolated-vm');
    cachedBackend = 'isolated-vm';
  } catch {
    // 降级到 Node vm
    cachedBackend = 'vm';
  }
  return cachedBackend;
}

/**
 * 沙箱失败不能静默返回 [](那会让坏掉的 code_predicate 伪装成"通过"),
 * 而是返回一条明确的硬违规,让 deterministic 分数和报告都能看到。
 */
function sandboxFailure(backend: SandboxBackend, reason: string): Violation[] {
  const message = `code_predicate sandbox (${backend}) failed: ${reason}`;
  console.warn(`[Sandbox:${backend}] ${message}`);
  return [{ constraint_id: SANDBOX_ERROR_CONSTRAINT_ID, severity: 'hard', message, location: {} }];
}

function parseViolations(backend: SandboxBackend, resultStr: unknown): Violation[] {
  const parsed = typeof resultStr === 'string' ? JSON.parse(resultStr) : resultStr;
  if (Array.isArray(parsed)) return parsed as Violation[];
  return sandboxFailure(backend, `check() must return an array, got ${typeof parsed}`);
}

/**
 * 在沙箱中执行 code_predicate.impl,返回 Violation[]。
 *
 * impl 约定: 一段 JS 代码,定义 `function check(artifact) { return violations }`。
 * 未定义 check → 视为无违规([])。
 *
 * @param impl 实现代码字符串
 * @param artifact 输入工件
 * @returns Violation[];抛错 / 超时 / 返回非数组 → 一条 SANDBOX_ERROR_CONSTRAINT_ID 硬违规
 */
export function runInSandbox(impl: string, artifact: Artifact): Violation[] {
  return makeSandboxedPredicate(impl)(artifact);
}

/**
 * isolated-vm 后端: 最强隔离(独立 V8 isolate,无全局 API)。
 */
function runInIsolatedVm(impl: string, artifact: Artifact): Violation[] {
  const ivm = ivmModule;
  const isolate = new ivm.Isolate({ memoryLimit: MEMORY_LIMIT });
  const context = isolate.createContextSync();
  const jail = context.global;
  jail.setSync('global', jail.derefInto());

  // 注入 artifact + 辅助函数
  const artifactJson = JSON.stringify(artifact);
  // wrapper: impl 代码定义 check(artifact),我们调用它
  const wrappedCode = `
    ${impl}
    // 约定: impl 定义 check 函数,或最后一条表达式是 Violation[]
    const __artifact = JSON.parse(${JSON.stringify(artifactJson)});
    const __result = (typeof check === 'function') ? check(__artifact) : [];
    JSON.stringify(__result || []);
  `;

  try {
    const script = isolate.compileScriptSync(wrappedCode);
    const resultStr = script.runSync(context, { timeout: TIMEOUT_MS });
    return parseViolations('isolated-vm', resultStr);
  } catch (e) {
    return sandboxFailure('isolated-vm', (e as Error).message);
  } finally {
    isolate.dispose();
  }
}

/**
 * Node vm 后端(降级): 隔离性弱(共享 process),但有超时。
 * 仅在 isolated-vm 不可用时使用。
 *
 * impl 在 makeSandboxedPredicate 阶段编译一次为 vm.Script;每次调用只新建空 context
 * (调用之间不共享全局状态)并通过 __artifactJson 注入工件。
 */
function makeNodeVmPredicate(impl: string): (artifact: Artifact) => Violation[] {
  const wrappedCode = `
    (function() {
      ${impl}
      const __artifact = JSON.parse(__artifactJson);
      const __result = (typeof check === 'function') ? check(__artifact) : [];
      return JSON.stringify(__result || []);
    })()
  `;
  let script: vm.Script;
  try {
    script = new vm.Script(wrappedCode, { filename: 'code_predicate.js' });
  } catch (e) {
    const reason = `compile error: ${(e as Error).message}`;
    return () => sandboxFailure('vm', reason);
  }
  return (artifact: Artifact): Violation[] => {
    // 空 context,无 require/fs;只注入工件 JSON 字符串
    const context = vm.createContext({ __artifactJson: JSON.stringify(artifact) });
    try {
      return parseViolations('vm', script.runInContext(context, { timeout: TIMEOUT_MS }));
    } catch (e) {
      return sandboxFailure('vm', (e as Error).message);
    }
  };
}

/**
 * makeSandboxedPredicate: 把 code_predicate.impl 字符串编译为 Predicate。
 * node:vm 后端在这里预编译脚本,score() 热路径不再重复编译。
 */
export function makeSandboxedPredicate(impl: string): (artifact: Artifact) => Violation[] {
  if (detectSandboxBackend() === 'isolated-vm') {
    return (artifact: Artifact): Violation[] => runInIsolatedVm(impl, artifact);
  }
  return makeNodeVmPredicate(impl);
}
