import { chooseAiMoveWithStats, type AiMove, type AiSearchResult } from './ai';
import type { AiWorkerRequest, AiWorkerResponse } from './aiWorker';
import type { AiDifficulty, GameState } from './types';

interface PendingTask {
  requestId: number;
  state: GameState;
  difficulty: AiDifficulty;
  resolve: (result: AiSearchResult | null) => void;
  fallbackTimer: number | null;
}

/**
 * 异步 AI 思考调度器：
 * - 优先使用独立 Web Worker 在后台线程计算，确保棋子动画与界面 60fps 丝滑不卡顿；
 * - 若运行环境不支持或禁止创建 Worker（如部分 WebView / 沙箱），自动无感降级为主线程异步计算；
 * - 支持随时取消进行中的思考（悔棋、重开、切换模式或返回首页时绝不串步）。
 */
class AiWorkerClient {
  private worker: Worker | null = null;
  private workerFailed = false;
  private seq = 0;
  private pending: PendingTask | null = null;

  private ensureWorker(): Worker | null {
    if (this.workerFailed) return null;
    if (this.worker) return this.worker;
    if (typeof Worker === 'undefined') {
      this.workerFailed = true;
      return null;
    }
    try {
      const worker = new Worker(new URL('./aiWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<AiWorkerResponse>) => {
        const { requestId, result } = event.data;
        if (!this.pending || this.pending.requestId !== requestId) return;
        const task = this.pending;
        this.pending = null;
        task.resolve(result);
      };
      worker.onerror = () => {
        this.workerFailed = true;
        this.worker?.terminate();
        this.worker = null;
        if (this.pending) {
          const task = this.pending;
          this.pending = null;
          // 无感降级为主线程计算，确保对局绝不卡死
          const fallbackResult = chooseAiMoveWithStats(task.state, task.difficulty);
          task.resolve(fallbackResult);
        }
      };
      this.worker = worker;
      return worker;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  /** 取消当前尚未返回的 AI 思考任务 */
  cancel(): void {
    this.seq++;
    if (this.pending) {
      if (this.pending.fallbackTimer !== null) {
        window.clearTimeout(this.pending.fallbackTimer);
      }
      const task = this.pending;
      this.pending = null;
      task.resolve(null);
    }
  }

  /** 请求 AI 在后台计算一步棋；若被取消则返回 null */
  requestMove(
    state: GameState,
    difficulty: AiDifficulty
  ): Promise<AiSearchResult | null> {
    this.cancel();
    const requestId = ++this.seq;

    return new Promise((resolve) => {
      const worker = this.ensureWorker();
      if (worker) {
        this.pending = { requestId, state, difficulty, resolve, fallbackTimer: null };
        const msg: AiWorkerRequest = { requestId, state, difficulty };
        try {
          worker.postMessage(msg);
          return;
        } catch {
          this.workerFailed = true;
          this.worker?.terminate();
          this.worker = null;
          this.pending = null;
        }
      }

      // 降级回退：在下一帧主线程计算，避免阻塞当前渲染提交
      const timer = window.setTimeout(() => {
        if (!this.pending || this.pending.requestId !== requestId) return;
        this.pending = null;
        const result = chooseAiMoveWithStats(state, difficulty);
        resolve(result);
      }, 16);
      this.pending = { requestId, state, difficulty, resolve, fallbackTimer: timer };
    });
  }
}

export const aiClient = new AiWorkerClient();
export type { AiMove, AiSearchResult };
