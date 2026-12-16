/**
 * Crucible Live Env — 内存事件总线。
 * spec ref: 2026-06-30-crucible-live-env-design.md §3.3
 *
 * 两个消费模式互不干扰:
 *   - subscribe: UI 用(SSE 推送),可多订阅
 *   - drain:     Workflow 用(轮间一次性拿走未消费事件)
 * 两者读同一份 in-memory log,只是 drain 多维护一个"未消费指针"。
 *
 * subscribe handler 抛错不影响其他订阅者(隔离)。
 *
 * log 有容量上限(默认 ENV_CONST.EVENT_BUS_MAX_LOG):超出时丢最旧的事件,drain 指针同步前移。
 * 若被丢的事件还没被 drain,workflow 就拿不到它们 — 上限远大于单场景事件数,正常不会触发。
 */
import type { EventBus, LiveEnvEvent } from './types.js';
import { ENV_CONST } from './constants.js';

export function createEventBus(maxLog: number = ENV_CONST.EVENT_BUS_MAX_LOG): EventBus {
  const log: LiveEnvEvent[] = [];
  const subscribers = new Set<(e: LiveEnvEvent) => void>();
  let drainPointer = 0;

  return {
    publish(event: LiveEnvEvent): void {
      log.push(event);
      if (log.length > maxLog) {
        const dropped = log.length - maxLog;
        log.splice(0, dropped);
        drainPointer = Math.max(0, drainPointer - dropped);
      }
      for (const handler of subscribers) {
        try {
          handler(event);
        } catch {
          // 一个订阅者抛错不影响其他订阅者(隔离,spec §4.2)
        }
      }
    },

    subscribe(handler: (e: LiveEnvEvent) => void): () => void {
      subscribers.add(handler);
      return () => subscribers.delete(handler);
    },

    drain(): LiveEnvEvent[] {
      const pending = log.slice(drainPointer);
      drainPointer = log.length;
      return pending;
    },

    snapshot(): readonly LiveEnvEvent[] {
      return log;
    },
  };
}
