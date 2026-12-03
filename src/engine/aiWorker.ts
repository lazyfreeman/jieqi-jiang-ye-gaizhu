import { chooseAiMoveWithStats, type AiSearchResult } from './ai';
import type { AiDifficulty, GameState } from './types';

export interface AiWorkerRequest {
  requestId: number;
  state: GameState;
  difficulty: AiDifficulty;
}

export interface AiWorkerResponse {
  requestId: number;
  result: AiSearchResult;
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<AiWorkerRequest>) => void) | null;
  postMessage: (message: AiWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<AiWorkerRequest>) => {
  const { requestId, state, difficulty } = event.data;
  const result = chooseAiMoveWithStats(state, difficulty);
  workerScope.postMessage({ requestId, result });
};
