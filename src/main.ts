import './styles.css';
import { aiClient } from './engine/aiClient';
import {
  coordKey,
  evaluatePieceMoveRisks,
  getThreatenedOwnPieces,
  type MoveCaptureRisk,
  type ThreatenedPieceInfo,
} from './engine/captureHint';
import {
  applyMove,
  BOARD_COLS,
  BOARD_ROWS,
  createAgreedDrawState,
  createInitialState,
  createInitialStateFromSeed,
  createResignState,
  findRevealedKing,
  generateMatchSeed,
  getApparentSide,
  getBlockedMoveThreats,
  getCheckingPieces,
  getGameVariant,
  getLegalMovesForPiece,
  getPseudoLegalMovesForPiece,
  getRemainingHiddenPool,
  getRuleWarning,
  oppositeSide,
  PIECE_LABELS,
  positionKey,
  REPETITION_LIMIT,
  sideName,
  variantName,
} from './engine/rules';
import type {
  AiDifficulty,
  Coord,
  GameMode,
  GameState,
  GameVariant,
  Palace,
  Piece,
  RuleWarning,
  Side,
} from './engine/types';
import {
  extractRoomCode,
  formatRoomCodeDisplay,
  generateRoomCode,
  probeMqttBrokers,
  type BrokerProbeHandle,
  type BrokerProbeSnapshot,
} from './net/mqttClient';
import {
  P2PSession,
  type P2PConnectionStatus,
  type P2PRole,
} from './net/p2pSession';
import {
  computeUndoTargetPly,
  replayMovesFromSeed,
  type P2PMessage,
} from './net/protocol';
import {
  startGuestRoom,
  startHostRoom,
  type RoomSignalingHandle,
} from './net/roomSignaling';
import { buildCapturedDisplayItems } from './ui/captureDisplay';
import { computeMoveDurationMs, sampleMoveAnimationFrame } from './ui/moveAnimation';
import { sound } from './ui/sound';
import { initToySafeArea } from './ui/safeArea';
import { DEFAULT_MAX_RECORDS, fetchToyUserInfo, gameRecordRepo } from './storage/bilibiliCloud';
import {
  createGameRecord,
  exportGameRecordsAsJson,
  formatPlayerLabel,
  formatRecordMetaLine,
  formatRecordOutcome,
  formatRecordTimestamp,
  formatRecordTitle,
  getBilibiliSpaceUrl,
  replayGameRecordTimeline,
  type GameRecord,
  type GameRecordSummary,
  type PlayerInfo,
} from './storage/gameRecord';
import {
  buildReplayShareUrl,
  decodeReplayShareToken,
  encodeReplayShareToken,
  extractReplayTokenFromLocation,
} from './storage/replayShare';
import {
  CURRENT_UPDATE_NOTICE,
  markUpdateNoticeSeen,
  resolveAutoShowUpdateNoticeDecision,
} from './storage/updateNotice';

type AppView = 'home' | 'game' | 'replay';

type RecordFilterMode = 'all' | 'favorite' | GameMode;

interface RecordsStoreState {
  showModal: boolean;
  filter: RecordFilterMode;
  loadingDetailId: string | null;
  togglingFavoriteId: string | null;
  batchMode: boolean;
  selectedIds: string[];
  batchExporting: boolean;
  batchExportProgress: { loaded: number; total: number } | null;
  includePlayersInExport: boolean;
  lastAutoSaveStatus: 'idle' | 'saving' | 'saved_cloud' | 'info' | 'error';
  lastAutoSaveMessage: string | null;
  lastSavedRecordId: string | null;
  lastSavedSignature: string | null;
}

interface ReplayStoreState {
  record: GameRecord;
  timeline: GameState[];
  ply: number;
  flippedView: boolean;
  revealDark: boolean;
  autoPlaying: boolean;
  returnView: 'home' | 'game';
  reopenRecordsOnBack: boolean;
}

interface InspectedThreat {
  target: Coord;
  kingPos: Coord;
  attackers: Piece[];
}

type ConfirmDialogState =
  | {
    kind: 'resign';
    resigningSide: Side;
    title: string;
    message: string;
    confirmLabel: string;
    confirmTone: 'danger';
  }
  | {
    kind: 'online_draw';
    title: string;
    message: string;
    confirmLabel: string;
    confirmTone: 'primary';
  }
  | {
    kind: 'online_undo';
    title: string;
    message: string;
    confirmLabel: string;
    confirmTone: 'primary';
  }
  | {
    kind: 'delete_record';
    recordId: string;
    title: string;
    message: string;
    confirmLabel: string;
    confirmTone: 'danger';
  };

type OnlineConnectMethod = 'room' | 'manual';

type OnlinePendingRequest = 'undo' | 'draw' | 'rematch';

type OnlineIncomingRequest =
  | { kind: 'undo'; targetPly: number }
  | { kind: 'draw' }
  | { kind: 'rematch' };

interface OnlineStoreState {
  method: OnlineConnectMethod;
  tab: P2PRole;
  modalIntent: 'new' | 'resume';
  hostSideChoice: Side;
  hostVariantChoice: GameVariant;
  hostSide: Side;
  variant: GameVariant;
  role: P2PRole;
  status: P2PConnectionStatus;
  busy: boolean;
  roomCode: string;
  roomInput: string;
  readyBrokers: number;
  brokerProbe: BrokerProbeSnapshot | null;
  brokerProbeCheckedAt: number | null;
  generatedCode: string;
  inputCode: string;
  errorMessage: string | null;
  seed: number | null;
  matchId: number;
  pendingOutgoing: OnlinePendingRequest | null;
  pendingIncoming: OnlineIncomingRequest | null;
  peerLeft: boolean;
  desynced: boolean;
  localPlayer: PlayerInfo | null;
  peerPlayer: PlayerInfo | null;
}

interface AppStore {
  view: AppView;
  mode: GameMode;
  variant: GameVariant;
  difficulty: AiDifficulty;
  pveSide: Side; // 首页人机卡片选择的执棋方
  humanSide: Side; // 当前人机/联机对局本地玩家实际执棋方
  flippedView: boolean;
  initialState: GameState;
  gameStartedAt: string;
  state: GameState;
  undoStack: GameState[];
  selected: Coord | null;
  legalTargets: Coord[];
  blockedTargets: Coord[];
  targetRisks: Map<string, MoveCaptureRisk>;
  inspectedThreat: InspectedThreat | null;
  captureHintEnabled: boolean;
  aiThinking: boolean;
  showMenu: boolean;
  showRulesModal: boolean;
  showUpdateNoticeModal: boolean;
  showVictoryModal: boolean;
  showOnlineModal: boolean;
  toastMessage: string | null;
  lastSpawnedPalaceSide: Side | null;
  lastFlippedCoord: Coord | null;
  animateLastMove: boolean;
  ruleWarning: RuleWarning | null;
  pvpDrawOfferBy: Side | null;
  confirmDialog: ConfirmDialogState | null;
  shareModal: { record: GameRecord; includePlayers: boolean } | null;
  online: OnlineStoreState;
  records: RecordsStoreState;
  replay: ReplayStoreState | null;
}

const CAPTURE_HINT_STORAGE_KEY = 'jieqi_capture_hint';
const VARIANT_STORAGE_KEY = 'jieqi_variant';

function loadCaptureHintEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(CAPTURE_HINT_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function saveCaptureHintEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(CAPTURE_HINT_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // 忽略隐私模式等存储异常
  }
}

function loadGameVariant(): GameVariant {
  try {
    const raw = window.localStorage.getItem(VARIANT_STORAGE_KEY);
    if (raw === 'faction') return 'faction';
    return 'mixed';
  } catch {
    return 'mixed';
  }
}

function saveGameVariant(variant: GameVariant): void {
  try {
    window.localStorage.setItem(VARIANT_STORAGE_KEY, variant);
  } catch {
    // 忽略隐私模式等存储异常
  }
}

const initialVariant = loadGameVariant();
const initialGameState = createInitialState(Math.random, initialVariant);

const store: AppStore = {
  view: 'home',
  mode: 'pve',
  variant: initialVariant,
  difficulty: 'medium',
  pveSide: 'red',
  humanSide: 'red',
  flippedView: false,
  initialState: initialGameState,
  gameStartedAt: new Date().toISOString(),
  state: initialGameState,
  undoStack: [],
  selected: null,
  legalTargets: [],
  blockedTargets: [],
  targetRisks: new Map(),
  inspectedThreat: null,
  captureHintEnabled: loadCaptureHintEnabled(),
  aiThinking: false,
  showMenu: false,
  showRulesModal: false,
  showUpdateNoticeModal: false,
  showVictoryModal: false,
  showOnlineModal: false,
  toastMessage: null,
  lastSpawnedPalaceSide: null,
  lastFlippedCoord: null,
  animateLastMove: false,
  ruleWarning: null,
  pvpDrawOfferBy: null,
  confirmDialog: null,
  shareModal: null,
  online: {
    method: 'room',
    tab: 'host',
    modalIntent: 'new',
    hostSideChoice: 'red',
    hostVariantChoice: initialVariant,
    hostSide: 'red',
    variant: initialVariant,
    role: 'host',
    status: 'idle',
    busy: false,
    roomCode: '',
    roomInput: '',
    readyBrokers: 0,
    brokerProbe: null,
    brokerProbeCheckedAt: null,
    generatedCode: '',
    inputCode: '',
    errorMessage: null,
    seed: null,
    matchId: 0,
    pendingOutgoing: null,
    pendingIncoming: null,
    peerLeft: false,
    desynced: false,
    localPlayer: null,
    peerPlayer: null,
  },
  records: {
    showModal: false,
    filter: 'all',
    loadingDetailId: null,
    togglingFavoriteId: null,
    batchMode: false,
    selectedIds: [],
    batchExporting: false,
    batchExportProgress: null,
    includePlayersInExport: false,
    lastAutoSaveStatus: 'idle',
    lastAutoSaveMessage: null,
    lastSavedRecordId: null,
    lastSavedSignature: null,
  },
  replay: null,
};

let onlineSession: P2PSession | null = null;
let roomSignaling: RoomSignalingHandle | null = null;
let brokerProbeHandle: BrokerProbeHandle | null = null;
let brokerProbeSeq = 0;
const BROKER_PROBE_CACHE_MS = 30_000;

let aiTimer: number | null = null;
let toastTimer: number | null = null;
let victoryModalTimer: number | null = null;
let replayAutoTimer: number | null = null;

interface ActiveMoveAnimation {
  id: number;
  from: Coord;
  to: Coord;
  movingPieceBefore: Piece;
  movingPieceAfter: Piece;
  capturedPieceBefore: Piece | null;
  wasDark: boolean;
  startedAt: number;
  durationMs: number;
  impactTriggered: boolean;
  feedbackPlayed: boolean;
}

let activeMoveAnim: ActiveMoveAnimation | null = null;
let moveAnimRafId: number | null = null;
let moveAnimSeq = 0;

const VICTORY_MODAL_DELAY_MS = 1600;

function clearVictoryModalTimer(): void {
  if (victoryModalTimer !== null) {
    window.clearTimeout(victoryModalTimer);
    victoryModalTimer = null;
  }
}

function scheduleVictoryModal(delayMs = VICTORY_MODAL_DELAY_MS): void {
  clearVictoryModalTimer();
  victoryModalTimer = window.setTimeout(() => {
    victoryModalTimer = null;
    if (
      store.view === 'game' &&
      (store.state.winner || store.state.draw) &&
      !store.showRulesModal &&
      !store.showUpdateNoticeModal
    ) {
      store.showVictoryModal = true;
      render();
    }
  }, delayMs);
}

function clearToast(): void {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  store.toastMessage = null;
}

function showToast(message: string): void {
  clearToast();
  store.toastMessage = message;
  render();
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    store.toastMessage = null;
    render();
  }, 2400);
}

function clearAiTimer(): void {
  aiClient.cancel();
  if (aiTimer !== null) {
    window.clearTimeout(aiTimer);
    aiTimer = null;
  }
  store.aiThinking = false;
}

function clearSelection(): void {
  store.selected = null;
  store.legalTargets = [];
  store.blockedTargets = [];
  store.targetRisks = new Map();
  store.inspectedThreat = null;
}

function refreshSelectionTargetRisks(): void {
  if (!store.captureHintEnabled || !store.selected) {
    store.targetRisks = new Map();
    return;
  }
  const piece = store.state.board[store.selected.row][store.selected.col];
  if (!piece) {
    store.targetRisks = new Map();
    return;
  }
  store.targetRisks = evaluatePieceMoveRisks(store.state, piece, store.legalTargets);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 回退到 execCommand
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function hasResumableOnlineMatch(): boolean {
  return (
    store.mode === 'online' &&
    store.online.seed !== null &&
    !store.state.winner &&
    !store.state.draw
  );
}

function closeRoomSignaling(): void {
  if (roomSignaling) {
    roomSignaling.close();
    roomSignaling = null;
  }
}

function stopBrokerProbe(): void {
  brokerProbeSeq += 1;
  if (brokerProbeHandle) {
    brokerProbeHandle.cancel();
    brokerProbeHandle = null;
  }
  if (store.online.brokerProbe && !store.online.brokerProbe.done) {
    store.online.brokerProbe = null;
    store.online.brokerProbeCheckedAt = null;
  }
}

function shouldShowBrokerProbe(o: OnlineStoreState): boolean {
  if (!P2PSession.isSupported()) return false;
  if (o.method !== 'room') return false;
  if (store.mode === 'online' && o.status === 'connected') return false;
  return o.status === 'idle' || o.status === 'disconnected' || o.status === 'failed';
}

function renderBrokerProbeCard(o: OnlineStoreState): string {
  if (!shouldShowBrokerProbe(o)) return '';

  if (typeof WebSocket === 'undefined') {
    return `
      <div class="online-broker-probe tone-error" role="status" aria-live="polite">
        <div class="broker-probe-head">
          <div class="broker-probe-summary">
            <span class="broker-probe-dot" aria-hidden="true"></span>
            <strong>当前环境不支持 WebSocket，无法连接公共节点</strong>
          </div>
        </div>
        <div class="broker-probe-guide">房间号联机依赖公共节点，建议改用「手动口令直连」。</div>
        ${o.errorMessage
        ? ''
        : `<button type="button" class="online-error-fallback-btn" data-action="online-method-manual">改用手动口令直连</button>`
      }
      </div>
    `;
  }

  const probe = o.brokerProbe;
  let toneClass = 'tone-checking';
  let summaryText = '正在检测公共节点连通性…';
  let guideText = '';
  let showFallbackBtn = false;
  let showRetryBtn = false;

  if (probe) {
    if (probe.readyCount > 0) {
      toneClass = 'tone-ok';
      if (probe.done) {
        const latencyPart = probe.bestLatencyMs !== null ? ` · 最快 ${probe.bestLatencyMs}ms` : '';
        summaryText = `公共节点可连通：${probe.readyCount}/${probe.totalCount} 个可用${latencyPart}`;
        showRetryBtn = true;
      } else {
        summaryText = `公共节点可连通：已连上 ${probe.readyCount}/${probe.totalCount} 个（其余检测中…）`;
      }
    } else if (probe.done) {
      toneClass = 'tone-error';
      summaryText = `公共节点均无法连接（0/${probe.totalCount}）`;
      guideText = '当前网络暂无法连通公共信令节点，创建或加入房间号可能失败，建议改用「手动口令直连」。';
      showFallbackBtn = !o.errorMessage;
      showRetryBtn = true;
    } else {
      toneClass = 'tone-checking';
      summaryText =
        probe.failedCount > 0
          ? `正在检测公共节点连通性…（已检测 ${probe.failedCount}/${probe.totalCount}）`
          : `正在检测 ${probe.totalCount} 个公共节点连通性…`;
    }
  }

  const nodesHtml =
    probe && probe.items.length > 0
      ? `
        <div class="broker-probe-nodes" aria-label="各公共节点连接状态">
          ${probe.items
        .map((item) => {
          const stateClass =
            item.status === 'ok'
              ? 'is-ok'
              : item.status === 'failed'
                ? 'is-failed'
                : 'is-checking';
          const stateIcon = item.status === 'ok' ? '✓' : item.status === 'failed' ? '×' : '…';
          const detail =
            item.status === 'ok' && item.latencyMs !== null ? ` ${item.latencyMs}ms` : '';
          const title =
            item.status === 'ok'
              ? `${item.label}（${item.url}）：可连接${detail}`
              : item.status === 'failed'
                ? `${item.label}（${item.url}）：连接失败`
                : `${item.label}（${item.url}）：检测中`;
          return `<span class="broker-chip ${stateClass}" title="${escapeHtml(title)}"><span class="broker-chip-icon" aria-hidden="true">${stateIcon}</span>${escapeHtml(item.label)}${detail}</span>`;
        })
        .join('')}
        </div>
      `
      : '';

  return `
    <div class="online-broker-probe ${toneClass}" role="status" aria-live="polite">
      <div class="broker-probe-head">
        <div class="broker-probe-summary">
          <span class="broker-probe-dot" aria-hidden="true"></span>
          <strong>${summaryText}</strong>
        </div>
        ${showRetryBtn
      ? `<button type="button" class="broker-probe-retry-btn" data-action="online-recheck-brokers">重新检测</button>`
      : ''
    }
      </div>
      ${nodesHtml}
      ${guideText ? `<div class="broker-probe-guide">${guideText}</div>` : ''}
      ${showFallbackBtn
      ? `<button type="button" class="online-error-fallback-btn" data-action="online-method-manual">改用手动口令直连</button>`
      : ''
    }
    </div>
  `;
}

function updateBrokerProbeDom(): void {
  if (!store.showOnlineModal || typeof document === 'undefined') return;
  const slot = document.querySelector<HTMLElement>('[data-broker-probe-slot="true"]');
  if (slot) {
    slot.innerHTML = renderBrokerProbeCard(store.online);
  }
}

function startBrokerProbe(force = false): void {
  if (!store.showOnlineModal || !shouldShowBrokerProbe(store.online)) return;
  if (typeof WebSocket === 'undefined') {
    updateBrokerProbeDom();
    return;
  }

  if (!force) {
    if (brokerProbeHandle !== null) return;
    const prev = store.online.brokerProbe;
    const checkedAt = store.online.brokerProbeCheckedAt;
    if (
      prev &&
      prev.done &&
      prev.readyCount > 0 &&
      checkedAt !== null &&
      Date.now() - checkedAt < BROKER_PROBE_CACHE_MS
    ) {
      return;
    }
  }

  stopBrokerProbe();
  const runId = ++brokerProbeSeq;
  const handle = probeMqttBrokers({
    onUpdate: (snapshot) => {
      if (runId !== brokerProbeSeq) return;
      store.online.brokerProbe = snapshot;
      if (snapshot.done) {
        store.online.brokerProbeCheckedAt = Date.now();
        if (brokerProbeHandle === handle) {
          brokerProbeHandle = null;
        }
      }
      updateBrokerProbeDom();
    },
  });

  if (runId === brokerProbeSeq && !store.online.brokerProbe?.done) {
    brokerProbeHandle = handle;
  }
}

function maybeStartBrokerProbe(force = false): void {
  if (store.showOnlineModal && shouldShowBrokerProbe(store.online)) {
    startBrokerProbe(force);
  } else {
    stopBrokerProbe();
  }
}

function buildInviteUrl(roomCode: string): string | null {
  if (typeof window === 'undefined') return null;
  const proto = window.location.protocol;
  if (proto !== 'http:' && proto !== 'https:') return null;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('room', roomCode);
    return url.toString();
  } catch {
    return null;
  }
}

function clearOnlineHandshake(notifyPeer = true): void {
  closeRoomSignaling();
  if (onlineSession) {
    onlineSession.close(notifyPeer);
    onlineSession = null;
  }
  store.online.status = 'idle';
  store.online.busy = false;
  store.online.roomCode = '';
  store.online.readyBrokers = 0;
  store.online.generatedCode = '';
  store.online.inputCode = '';
  store.online.errorMessage = null;
  store.online.pendingOutgoing = null;
  store.online.pendingIncoming = null;
  store.online.peerLeft = false;
  store.online.peerPlayer = null;
}

function resetOnlineSession(keepTab = true, notifyPeer = true): void {
  closeRoomSignaling();
  if (onlineSession) {
    onlineSession.close(notifyPeer);
    onlineSession = null;
  }
  const prevMethod = store.online.method;
  const prevTab = store.online.tab;
  const prevHostSideChoice = store.online.hostSideChoice;
  const prevHostVariantChoice = store.online.hostVariantChoice;
  const prevLocalPlayer = store.online.localPlayer;
  const prevBrokerProbe = store.online.brokerProbe;
  const prevBrokerProbeCheckedAt = store.online.brokerProbeCheckedAt;
  store.online = {
    method: keepTab ? prevMethod : 'room',
    tab: keepTab ? prevTab : 'host',
    modalIntent: 'new',
    hostSideChoice: keepTab ? prevHostSideChoice : 'red',
    hostVariantChoice: keepTab ? prevHostVariantChoice : store.variant,
    hostSide: 'red',
    variant: keepTab ? prevHostVariantChoice : store.variant,
    role: keepTab ? prevTab : 'host',
    status: 'idle',
    busy: false,
    roomCode: '',
    roomInput: '',
    readyBrokers: 0,
    brokerProbe: prevBrokerProbe,
    brokerProbeCheckedAt: prevBrokerProbeCheckedAt,
    generatedCode: '',
    inputCode: '',
    errorMessage: null,
    seed: null,
    matchId: 0,
    pendingOutgoing: null,
    pendingIncoming: null,
    peerLeft: false,
    desynced: false,
    localPlayer: prevLocalPlayer,
    peerPlayer: null,
  };
}

function getOnlinePlayerForSide(side: Side): PlayerInfo | undefined {
  if (store.mode !== 'online') return undefined;
  return side === store.humanSide
    ? (store.online.localPlayer ?? undefined)
    : (store.online.peerPlayer ?? undefined);
}

function getOnlinePlayersBySide(): { redPlayer?: PlayerInfo; blackPlayer?: PlayerInfo } {
  if (store.mode !== 'online') return {};
  const redPlayer = getOnlinePlayerForSide('red');
  const blackPlayer = getOnlinePlayerForSide('black');
  return {
    ...(redPlayer ? { redPlayer } : {}),
    ...(blackPlayer ? { blackPlayer } : {}),
  };
}

function sendLocalPlayerInfoIfConnected(matchId?: number): void {
  if (!onlineSession || store.online.status !== 'connected' || !store.online.localPlayer) {
    return;
  }
  onlineSession.send({
    type: 'player_info',
    ...(matchId && matchId > 0 ? { matchId } : {}),
    player: store.online.localPlayer,
  });
}

async function refreshLocalPlayerInfo(forceRefresh = false): Promise<void> {
  const info = await fetchToyUserInfo({ forceRefresh });
  if (!info) return;
  const changed =
    store.online.localPlayer?.name !== info.name ||
    store.online.localPlayer?.uid !== info.uid;
  store.online.localPlayer = info;
  if (onlineSession && store.online.status === 'connected') {
    sendLocalPlayerInfoIfConnected(store.online.matchId);
  }
  if (changed && (store.mode === 'online' || store.showOnlineModal)) {
    render();
  }
}

function hasResumableGame(): boolean {
  if (store.mode === 'online') {
    return (
      store.online.status === 'connected' ||
      store.online.status === 'reconnecting' ||
      (store.state.moveCount > 0 && !store.state.winner && !store.state.draw)
    );
  }
  return store.state.moveCount > 0 && !store.state.winner && !store.state.draw;
}

function resetRecordTracking(): void {
  store.records.lastAutoSaveStatus = 'idle';
  store.records.lastAutoSaveMessage = null;
  store.records.lastSavedRecordId = null;
  store.records.lastSavedSignature = null;
}

function buildCurrentRecordSignature(state: GameState): string {
  const endKind = state.lastEvents[0]?.kind ?? '';
  return [
    store.gameStartedAt,
    store.mode,
    getGameVariant(state),
    state.moveCount,
    positionKey(state),
    state.winner ?? '',
    state.draw ? '1' : '0',
    endKind,
  ].join('|');
}

function formatSaveOutcomeMessage(result: {
  syncedToCloud: boolean;
  status: string;
}): { kind: RecordsStoreState['lastAutoSaveStatus']; message: string | null } {
  if (result.syncedToCloud) {
    return { kind: 'saved_cloud', message: '已自动保存至哔哩哔哩云存档' };
  }
  switch (result.status) {
    case 'preview_readonly':
      return { kind: 'info', message: '预览模式不支持写入云存档，正式上线后自动保存' };
    case 'not_logged_in':
      return { kind: 'info', message: '未登录哔哩哔哩账号，本局未写入云存档' };
    case 'rate_limited':
      return { kind: 'error', message: '云存档请求过于频繁，请稍后再试' };
    case 'unavailable':
      return { kind: 'idle', message: null };
    default:
      return { kind: 'error', message: '云存档保存失败，请稍后重试' };
  }
}

function autoSaveFinishedGameIfNeeded(state: GameState): void {
  if (!state.winner && !state.draw) return;
  if (state.moveCount <= 0) return;

  const signature = buildCurrentRecordSignature(state);
  if (store.records.lastSavedSignature === signature) return;

  const record = createGameRecord(store.initialState, state, {
    mode: store.mode,
    difficulty: store.difficulty,
    humanSide: store.humanSide,
    startedAt: store.gameStartedAt,
    endedAt: Date.now(),
    ...getOnlinePlayersBySide(),
  });

  store.records.lastSavedSignature = signature;
  store.records.lastSavedRecordId = record.id;
  const env = gameRecordRepo.getStatusSnapshot().env;
  if (env === 'toy') {
    store.records.lastAutoSaveStatus = 'saving';
    store.records.lastAutoSaveMessage = '正在自动保存棋谱至云存档…';
  }

  void gameRecordRepo.saveRecord(record).then((res) => {
    if (store.records.lastSavedRecordId !== record.id) return;
    const formatted = formatSaveOutcomeMessage(res);
    store.records.lastAutoSaveStatus = formatted.kind;
    store.records.lastAutoSaveMessage = formatted.message;
    render();
  });
}

function stopReplayAutoPlay(): void {
  if (replayAutoTimer !== null) {
    window.clearInterval(replayAutoTimer);
    replayAutoTimer = null;
  }
  if (store.replay) {
    store.replay.autoPlaying = false;
  }
}

function setReplayPly(nextPly: number, pauseAuto = true): void {
  const replay = store.replay;
  if (!replay) return;
  if (pauseAuto) {
    stopReplayAutoPlay();
  }
  const maxPly = Math.max(0, replay.timeline.length - 1);
  const clamped = Math.max(0, Math.min(maxPly, nextPly));
  if (clamped !== replay.ply) {
    replay.ply = clamped;
    if (clamped > 0) {
      sound.playMove();
    }
  }
  if (clamped >= maxPly) {
    stopReplayAutoPlay();
  }
  render();
}

function toggleReplayAutoPlay(): void {
  const replay = store.replay;
  if (!replay) return;
  const maxPly = Math.max(0, replay.timeline.length - 1);
  if (maxPly === 0) return;

  if (replay.autoPlaying) {
    stopReplayAutoPlay();
    render();
    return;
  }

  if (replay.ply >= maxPly) {
    replay.ply = 0;
  }
  replay.autoPlaying = true;
  render();

  replayAutoTimer = window.setInterval(() => {
    if (store.view !== 'replay' || !store.replay || !store.replay.autoPlaying) {
      stopReplayAutoPlay();
      return;
    }
    const max = Math.max(0, store.replay.timeline.length - 1);
    if (store.replay.ply >= max) {
      stopReplayAutoPlay();
      render();
      return;
    }
    setReplayPly(store.replay.ply + 1, false);
  }, 1050);
}

function enterReplayView(
  record: GameRecord,
  returnView: 'home' | 'game',
  reopenRecordsOnBack: boolean
): void {
  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  stopReplayAutoPlay();
  clearSelection();

  let timeline: GameState[];
  try {
    timeline = replayGameRecordTimeline(record);
  } catch {
    showToast('棋谱数据异常，无法复盘');
    return;
  }

  const defaultFlipped =
    (record.mode === 'pve' || record.mode === 'online') && record.humanSide === 'black';

  store.showMenu = false;
  store.showVictoryModal = false;
  store.records.showModal = false;
  store.replay = {
    record,
    timeline,
    ply: 0,
    flippedView: defaultFlipped,
    revealDark: false,
    autoPlaying: false,
    returnView,
    reopenRecordsOnBack,
  };
  store.view = 'replay';
  render();
}

function exitReplayView(): void {
  stopReplayAutoPlay();
  const replay = store.replay;
  store.replay = null;
  if (!replay) {
    store.view = 'home';
    render();
    return;
  }
  store.view = replay.returnView;
  if (replay.reopenRecordsOnBack) {
    store.records.showModal = true;
  }
  render();
  if (store.view === 'game' && !store.records.showModal) {
    maybeTriggerAi();
  }
}

function openRecordsModal(): void {
  store.showMenu = false;
  store.showVictoryModal = false;
  store.records.showModal = true;
  render();
  void gameRecordRepo.loadIndex();
}

function getFilteredRecordSummaries(
  allSummaries: GameRecordSummary[] = gameRecordRepo.getCachedSummaries(),
  filter: RecordFilterMode = store.records.filter
): GameRecordSummary[] {
  if (filter === 'all') return allSummaries;
  if (filter === 'favorite') return allSummaries.filter((item) => Boolean(item.favorite));
  return allSummaries.filter((item) => item.mode === filter);
}

function downloadTextFile(
  filename: string,
  content: string,
  mimeType = 'application/json;charset=utf-8'
): boolean {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    return false;
  }
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
    return true;
  } catch {
    return false;
  }
}

function handleToggleBatchMode(): void {
  if (store.records.batchExporting) return;
  const next = !store.records.batchMode;
  store.records.batchMode = next;
  if (next) {
    const filtered = getFilteredRecordSummaries();
    store.records.selectedIds = filtered.map((item) => item.id);
  } else {
    store.records.selectedIds = [];
  }
  render();
}

function handleToggleSelectRecord(recordId: string): void {
  if (store.records.batchExporting) return;
  const idx = store.records.selectedIds.indexOf(recordId);
  if (idx >= 0) {
    store.records.selectedIds = store.records.selectedIds.filter((id) => id !== recordId);
  } else {
    store.records.selectedIds = [...store.records.selectedIds, recordId];
  }
  render();
}

function handleSelectAllFilteredRecords(): void {
  if (store.records.batchExporting) return;
  const filteredIds = getFilteredRecordSummaries().map((item) => item.id);
  const merged = new Set(store.records.selectedIds);
  for (const id of filteredIds) {
    merged.add(id);
  }
  store.records.selectedIds = Array.from(merged);
  render();
}

function handleInvertFilteredRecords(): void {
  if (store.records.batchExporting) return;
  const filteredIds = getFilteredRecordSummaries().map((item) => item.id);
  const selectedSet = new Set(store.records.selectedIds);
  for (const id of filteredIds) {
    if (selectedSet.has(id)) {
      selectedSet.delete(id);
    } else {
      selectedSet.add(id);
    }
  }
  store.records.selectedIds = Array.from(selectedSet);
  render();
}

function handleClearSelectedRecords(): void {
  if (store.records.batchExporting) return;
  store.records.selectedIds = [];
  render();
}

function handleBatchExportRecords(delivery: 'download' | 'copy'): void {
  if (store.records.batchExporting) return;
  const allSummaries = gameRecordRepo.getCachedSummaries();
  const validIdSet = new Set(allSummaries.map((item) => item.id));
  const targetIds = store.records.selectedIds.filter((id) => validIdSet.has(id));

  if (targetIds.length === 0) {
    showToast('请先勾选要导出的棋谱');
    return;
  }

  store.records.batchExporting = true;
  store.records.batchExportProgress = { loaded: 0, total: targetIds.length };
  render();

  void gameRecordRepo
    .loadRecordDetailsBatch(targetIds, {
      onProgress: (loaded, total) => {
        store.records.batchExportProgress = { loaded, total };
        render();
      },
    })
    .then(async (res) => {
      store.records.batchExporting = false;
      store.records.batchExportProgress = null;

      if (res.records.length === 0) {
        render();
        const snap = gameRecordRepo.getStatusSnapshot();
        showToast(snap.message || '未能加载所选棋谱，请稍后重试');
        return;
      }

      const snap = gameRecordRepo.getStatusSnapshot();
      const exported = exportGameRecordsAsJson(res.records, {
        filter: store.records.filter,
        includePlayers: store.records.includePlayersInExport,
        source: snap.env === 'unavailable' ? 'local' : 'bilibili-toy',
      });

      const skippedCount = res.missingIds.length + res.failedIds.length;
      const skippedHint = skippedCount > 0 ? `（另有 ${skippedCount} 局未能加载）` : '';

      if (delivery === 'copy') {
        const copied = await copyTextToClipboard(exported.content);
        render();
        if (copied) {
          showToast(`已复制 ${exported.payload.count} 局棋谱 JSON 到剪贴板${skippedHint}`);
        } else {
          showToast('复制到剪贴板失败，请尝试「下载 JSON」');
        }
        return;
      }

      const downloaded = downloadTextFile(exported.filename, exported.content);
      render();
      if (downloaded) {
        showToast(`已导出 ${exported.payload.count} 局棋谱：${exported.filename}${skippedHint}`);
      } else {
        const copied = await copyTextToClipboard(exported.content);
        if (copied) {
          showToast(`当前环境限制文件下载，已自动复制 ${exported.payload.count} 局 JSON 到剪贴板${skippedHint}`);
        } else {
          showToast('导出失败：请改用「复制 JSON」手动保存');
        }
      }
    });
}

function handleOpenRecordReplay(recordId: string): void {
  if (store.records.loadingDetailId) return;
  const returnView: 'home' | 'game' = store.view === 'game' ? 'game' : 'home';
  store.records.loadingDetailId = recordId;
  render();

  void gameRecordRepo.loadRecordDetail(recordId).then((record) => {
    store.records.loadingDetailId = null;
    if (!record) {
      render();
      showToast('无法加载该局棋谱（可能已被删除或网络异常）');
      return;
    }
    enterReplayView(record, returnView, true);
  });
}

function handleReplayCurrentGame(): void {
  if (store.state.moveCount <= 0) {
    showToast('当前尚未走子，暂无棋谱可复盘');
    return;
  }
  const record = createGameRecord(store.initialState, store.state, {
    id: store.records.lastSavedRecordId ?? undefined,
    mode: store.mode,
    difficulty: store.difficulty,
    humanSide: store.humanSide,
    startedAt: store.gameStartedAt,
    endedAt: Date.now(),
    ...getOnlinePlayersBySide(),
  });
  enterReplayView(record, 'game', false);
}

function renderPlayerLinkHtml(
  player: PlayerInfo | undefined,
  fallback: string,
  options: { includeUid?: boolean; className?: string } = {}
): string {
  const label = escapeHtml(formatPlayerLabel(player, fallback, Boolean(options.includeUid)));
  const spaceUrl = getBilibiliSpaceUrl(player?.uid);
  if (!spaceUrl) return label;
  const cls = options.className ? ` class="${options.className}"` : '';
  const titleAttr = ` title="点击打开 B 站个人主页 (UID: ${escapeHtml(player!.uid!)})"`;
  return `<a${cls} href="${spaceUrl}" target="_blank" rel="noopener noreferrer"${titleAttr}>${label}</a>`;
}

function executeShareReplayRecord(record: GameRecord, includePlayers: boolean): void {
  let token: string;
  try {
    token = encodeReplayShareToken(record, { includePlayers });
  } catch {
    showToast('棋谱数据异常，无法生成分享链接');
    return;
  }
  const shareUrl = buildReplayShareUrl(record, undefined, { includePlayers });
  const metaSummary = `${record.moveCount}步${record.endReason ? ` · ${record.endReason}` : ''}`;
  const shareText = shareUrl
    ? `来看看这局「动态九宫揭棋」复盘（${metaSummary}），点击直接查看：${shareUrl}`
    : `来看看这局「动态九宫揭棋」复盘（${metaSummary}）：${token}`;

  void copyTextToClipboard(shareText).then((ok) => {
    if (ok) {
      showToast(shareUrl ? '复盘链接已复制，好友点击即可打开查看' : '复盘口令已复制');
    } else {
      showToast('自动复制失败，请检查浏览器剪贴板权限');
    }
  });
}

function handleShareReplayRecord(record: GameRecord): void {
  const hasPlayerInfo =
    record.mode === 'online' && Boolean(record.redPlayer || record.blackPlayer);
  if (!hasPlayerInfo) {
    executeShareReplayRecord(record, false);
    return;
  }
  store.shareModal = {
    record,
    includePlayers: false,
  };
  render();
}

function handleShareCurrentGame(): void {
  if (store.state.moveCount <= 0) {
    showToast('当前尚未走子，暂无棋谱可分享');
    return;
  }
  const record = createGameRecord(store.initialState, store.state, {
    id: store.records.lastSavedRecordId ?? undefined,
    mode: store.mode,
    difficulty: store.difficulty,
    humanSide: store.humanSide,
    startedAt: store.gameStartedAt,
    endedAt: Date.now(),
    ...getOnlinePlayersBySide(),
  });
  handleShareReplayRecord(record);
}

function tryOpenReplayFromLocation(showErrorToast = false): boolean {
  if (typeof window === 'undefined') return false;

  const candidates: Array<{ hash?: string; search?: string }> = [window.location];
  try {
    if (window.parent && window.parent !== window) {
      candidates.push({ hash: window.parent.location.hash, search: window.parent.location.search });
    }
  } catch {
    // 跨域 iframe 无法访问 parent.location
  }
  try {
    if (window.top && window.top !== window && window.top !== window.parent) {
      candidates.push({ hash: window.top.location.hash, search: window.top.location.search });
    }
  } catch {
    // 跨域 iframe 无法访问 top.location
  }
  try {
    if (typeof document !== 'undefined' && document.referrer) {
      const refUrl = new URL(document.referrer);
      candidates.push({ hash: refUrl.hash, search: refUrl.search });
    }
  } catch {
    // ignore invalid referrer
  }

  let token: string | null = null;
  for (const loc of candidates) {
    try {
      token = extractReplayTokenFromLocation(loc);
    } catch {
      token = null;
    }
    if (token) break;
  }
  if (!token) return false;

  if (window.location.search) {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has('replay')) {
        params.delete('replay');
        const nextSearch = params.toString();
        const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
        window.history.replaceState(null, '', nextUrl);
      }
    } catch {
      // 忽略沙箱环境下 replaceState 限制
    }
  }

  const decoded = decodeReplayShareToken(token);
  if (!decoded) {
    if (showErrorToast) {
      showToast('分享的复盘链接无效或已损坏');
    }
    return false;
  }

  enterReplayView(decoded, 'home', false);
  showToast('已打开分享棋谱');
  return true;
}

function handleRequestDeleteRecord(recordId: string): void {
  const target = gameRecordRepo.getCachedSummaries().find((item) => item.id === recordId);
  const titleText = target ? formatRecordTitle(target) : '该局棋谱';
  store.confirmDialog = {
    kind: 'delete_record',
    recordId,
    title: '删除棋谱',
    message: `确定从哔哩哔哩云存档中删除「${titleText}」的棋谱记录吗？删除后不可恢复。`,
    confirmLabel: '确认删除',
    confirmTone: 'danger',
  };
  render();
}

function handleToggleFavoriteRecord(recordId: string): void {
  if (store.records.togglingFavoriteId) return;
  const cached = gameRecordRepo.getCachedSummaries().find((item) => item.id === recordId);
  const currentFavorite =
    cached?.favorite ?? (store.replay?.record.id === recordId ? Boolean(store.replay.record.favorite) : false);
  const nextFavorite = !currentFavorite;

  store.records.togglingFavoriteId = recordId;
  render();

  void gameRecordRepo.setRecordFavorite(recordId, nextFavorite).then((res) => {
    store.records.togglingFavoriteId = null;
    if (res.updated && store.replay && store.replay.record.id === recordId) {
      if (res.favorite) {
        store.replay.record.favorite = true;
      } else {
        delete store.replay.record.favorite;
      }
    }
    render();
    if (res.updated) {
      showToast(res.favorite ? '已收藏该局棋谱（超出上限也不会删除）' : '已取消收藏');
    } else {
      const snap = gameRecordRepo.getStatusSnapshot();
      if (snap.message) {
        showToast(snap.message);
      }
    }
  });
}

function resetGame(): void {
  if (store.mode === 'online') return;
  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  resetRecordTracking();
  const freshState = createInitialState(Math.random, store.variant);
  store.initialState = freshState;
  store.gameStartedAt = new Date().toISOString();
  store.state = freshState;
  store.undoStack = [];
  clearSelection();
  store.showMenu = false;
  store.showVictoryModal = false;
  store.lastSpawnedPalaceSide = null;
  store.lastFlippedCoord = null;
  store.ruleWarning = null;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  render();
  maybeTriggerAi();
}

function startOnlineMatch(
  seed: number,
  hostSide: Side,
  matchId: number,
  startedAt: string,
  variant: GameVariant = 'mixed'
): void {
  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  resetRecordTracking();
  const localSide: Side = store.online.role === 'host' ? hostSide : oppositeSide(hostSide);
  const freshState = createInitialStateFromSeed(seed, variant);
  store.mode = 'online';
  store.humanSide = localSide;
  store.flippedView = localSide === 'black';
  store.initialState = freshState;
  store.gameStartedAt = startedAt;
  store.state = freshState;
  store.undoStack = [];
  clearSelection();
  store.showMenu = false;
  store.showVictoryModal = false;
  store.showOnlineModal = false;
  stopBrokerProbe();
  store.lastSpawnedPalaceSide = null;
  store.lastFlippedCoord = null;
  store.animateLastMove = false;
  store.ruleWarning = null;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  store.online.hostSide = hostSide;
  store.online.variant = variant;
  store.online.seed = seed;
  store.online.matchId = matchId;
  store.online.modalIntent = 'new';
  store.online.pendingOutgoing = null;
  store.online.pendingIncoming = null;
  store.online.peerLeft = false;
  store.online.desynced = false;
  store.online.busy = false;
  store.online.errorMessage = null;
  store.view = 'game';
  render();
}

function resumeOnlineMatchFromSnapshot(
  msg: Extract<P2PMessage, { type: 'game_resume' }>
): void {
  const variant = msg.variant ?? 'mixed';
  const replayed = replayMovesFromSeed(msg.seed, msg.moves, variant);
  if (!replayed || positionKey(replayed.state) !== msg.posKey) {
    store.online.desynced = true;
    store.online.errorMessage = '残局同步校验失败，建议双方重新开局';
    render();
    showToast('残局同步校验失败，建议双方重新开局');
    return;
  }

  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  resetRecordTracking();
  const localSide = oppositeSide(msg.hostSide);
  store.mode = 'online';
  store.humanSide = localSide;
  store.flippedView = localSide === 'black';
  store.initialState = replayed.initialState;
  store.gameStartedAt = msg.startedAt;
  store.state = replayed.state;
  store.undoStack = replayed.undoStack;
  store.ruleWarning = getRuleWarning(replayed.state);
  clearSelection();
  store.showMenu = false;
  store.showVictoryModal = false;
  store.showOnlineModal = false;
  stopBrokerProbe();
  store.lastSpawnedPalaceSide = null;
  store.lastFlippedCoord = null;
  store.animateLastMove = false;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  store.online.hostSide = msg.hostSide;
  store.online.variant = variant;
  store.online.seed = msg.seed;
  store.online.matchId = msg.matchId;
  store.online.modalIntent = 'new';
  store.online.pendingOutgoing = null;
  store.online.pendingIncoming = null;
  store.online.peerLeft = false;
  store.online.desynced = false;
  store.online.busy = false;
  store.online.errorMessage = null;
  store.view = 'game';
  render();
  showToast('已重连并恢复当前对局！');
}

function startNextOnlineRematch(): void {
  if (!onlineSession || store.online.role !== 'host' || store.online.status !== 'connected') {
    return;
  }
  const nextHostSide = oppositeSide(store.online.hostSide);
  const nextMatchId = store.online.matchId + 1;
  const seed = generateMatchSeed();
  const startedAt = new Date().toISOString();
  const variant = store.online.variant;
  startOnlineMatch(seed, nextHostSide, nextMatchId, startedAt, variant);
  onlineSession.send({
    type: 'game_start',
    matchId: nextMatchId,
    seed,
    hostSide: nextHostSide,
    startedAt,
    variant,
    ...(store.online.localPlayer ? { hostPlayer: store.online.localPlayer } : {}),
  });
  showToast(`已开新局（${variantName(variant)}）：你执${store.humanSide === 'red' ? '红' : '黑'}`);
}

function rollbackToPly(targetPly: number): void {
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  while (store.state.moveCount > targetPly && store.undoStack.length > 0) {
    store.state = store.undoStack.pop()!;
  }
  clearSelection();
  store.ruleWarning = getRuleWarning(store.state);
  store.showVictoryModal = false;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  store.lastSpawnedPalaceSide = null;
  store.lastFlippedCoord = null;
  store.animateLastMove = false;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  store.online.pendingOutgoing = null;
  store.online.pendingIncoming = null;
  render();
}

function applyResignState(resigningSide: Side): void {
  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  const next = createResignState(store.state, resigningSide);
  store.state = next;
  store.ruleWarning = null;
  clearSelection();
  store.showMenu = false;
  store.confirmDialog = null;
  store.pvpDrawOfferBy = null;
  store.online.pendingOutgoing = null;
  store.online.pendingIncoming = null;
  autoSaveFinishedGameIfNeeded(next);
  scheduleVictoryModal(450);
  render();
}

function applyAgreedDrawState(): void {
  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  const next = createAgreedDrawState(store.state);
  store.state = next;
  store.ruleWarning = null;
  clearSelection();
  store.showMenu = false;
  store.confirmDialog = null;
  store.pvpDrawOfferBy = null;
  store.online.pendingOutgoing = null;
  store.online.pendingIncoming = null;
  autoSaveFinishedGameIfNeeded(next);
  scheduleVictoryModal(450);
  render();
}

function handleP2PMessage(msg: P2PMessage): void {
  switch (msg.type) {
    case 'game_start': {
      if (store.online.role === 'guest') {
        const isRematch = store.online.matchId > 0 && store.mode === 'online';
        const variant = msg.variant ?? 'mixed';
        if (msg.hostPlayer) {
          store.online.peerPlayer = msg.hostPlayer;
        }
        startOnlineMatch(msg.seed, msg.hostSide, msg.matchId, msg.startedAt, variant);
        if (store.online.localPlayer) {
          sendLocalPlayerInfoIfConnected(msg.matchId);
        } else {
          void refreshLocalPlayerInfo();
        }
        showToast(
          isRematch
            ? `新局开始（${variantName(variant)}）：你执${store.humanSide === 'red' ? '红' : '黑'}`
            : `已连线（${variantName(variant)}），你执${store.humanSide === 'red' ? '红' : '黑'}`
        );
      }
      break;
    }

    case 'game_resume': {
      if (store.online.role === 'guest') {
        if (msg.hostPlayer) {
          store.online.peerPlayer = msg.hostPlayer;
        }
        resumeOnlineMatchFromSnapshot(msg);
        if (store.online.localPlayer) {
          sendLocalPlayerInfoIfConnected(msg.matchId);
        } else {
          void refreshLocalPlayerInfo();
        }
      }
      break;
    }

    case 'player_info': {
      store.online.peerPlayer = msg.player;
      render();
      break;
    }

    case 'move': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (store.state.winner || store.state.draw) return;
      if (msg.ply !== store.state.moveCount + 1) {
        store.online.desynced = true;
        render();
        showToast('收到步数异常的走子，双方局面可能不一致');
        return;
      }
      if (store.state.turn === store.humanSide) return;
      const piece = store.state.board[msg.from.row]?.[msg.from.col];
      if (!piece || getApparentSide(piece) !== store.state.turn) return;
      const legal = getLegalMovesForPiece(store.state, piece);
      if (!legal.some((m) => m.row === msg.to.row && m.col === msg.to.col)) {
        store.online.desynced = true;
        render();
        showToast('收到不合法的远端走子，建议重新开局');
        return;
      }
      if (store.online.pendingOutgoing === 'undo') {
        store.online.pendingOutgoing = null;
      }
      executeMove(msg.from, msg.to, 'remote');
      if (positionKey(store.state) !== msg.posKey) {
        store.online.desynced = true;
        render();
        showToast('检测到双方局面哈希不一致，建议重新开局');
      }
      break;
    }

    case 'undo_request': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (
        store.state.winner ||
        store.state.draw ||
        msg.targetPly >= store.state.moveCount ||
        store.undoStack.length < store.state.moveCount - msg.targetPly
      ) {
        onlineSession?.send({
          type: 'undo_response',
          matchId: msg.matchId,
          targetPly: msg.targetPly,
          accepted: false,
        });
        return;
      }
      store.online.pendingIncoming = { kind: 'undo', targetPly: msg.targetPly };
      render();
      break;
    }

    case 'undo_response': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (store.online.pendingOutgoing === 'undo') {
        store.online.pendingOutgoing = null;
      }
      if (msg.accepted) {
        rollbackToPly(msg.targetPly);
        showToast('对方同意了悔棋');
      } else {
        render();
        showToast('对方拒绝了悔棋');
      }
      break;
    }

    case 'draw_request': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (store.state.winner || store.state.draw) return;
      if (store.online.pendingOutgoing === 'draw') {
        onlineSession?.send({ type: 'draw_response', matchId: msg.matchId, accepted: true });
        applyAgreedDrawState();
        showToast('双方同意和棋');
        return;
      }
      store.online.pendingIncoming = { kind: 'draw' };
      render();
      break;
    }

    case 'draw_response': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (store.online.pendingOutgoing === 'draw') {
        store.online.pendingOutgoing = null;
      }
      if (msg.accepted) {
        applyAgreedDrawState();
        showToast('对方同意了和棋');
      } else {
        render();
        showToast('对方拒绝了和棋');
      }
      break;
    }

    case 'resign': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (store.state.winner || store.state.draw) return;
      applyResignState(oppositeSide(store.humanSide));
      showToast('对方已认输');
      break;
    }

    case 'rematch_request': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (store.online.pendingOutgoing === 'rematch') {
        store.online.pendingOutgoing = null;
        if (store.online.role === 'host') {
          startNextOnlineRematch();
        } else {
          onlineSession?.send({ type: 'rematch_response', matchId: msg.matchId, accepted: true });
          showToast('正在等待房主发牌开新局…');
        }
        return;
      }
      store.online.pendingIncoming = { kind: 'rematch' };
      render();
      break;
    }

    case 'rematch_response': {
      if (store.mode !== 'online' || msg.matchId !== store.online.matchId) return;
      if (store.online.pendingOutgoing === 'rematch') {
        store.online.pendingOutgoing = null;
      }
      if (msg.accepted) {
        if (store.online.role === 'host') {
          startNextOnlineRematch();
        } else {
          showToast('对方同意再来一局，正在等待发牌…');
        }
      } else {
        render();
        showToast('对方婉拒了再来一局');
      }
      break;
    }

    case 'leave': {
      store.online.peerLeft = true;
      store.online.pendingOutgoing = null;
      store.online.pendingIncoming = null;
      if (onlineSession) {
        onlineSession.close(false);
        onlineSession = null;
      }
      store.online.status = 'disconnected';
      render();
      showToast('对方已离开联机房间');
      break;
    }
  }
}

function createOnlineSession(role: P2PRole, intent: 'new' | 'resume'): P2PSession {
  if (onlineSession) {
    onlineSession.close(true);
    onlineSession = null;
  }
  store.online.role = role;
  store.online.status = 'idle';
  store.online.errorMessage = null;
  store.online.peerLeft = false;

  let sessionMatchInitialized = false;

  const session = new P2PSession(role, {
    onStatusChange: (status) => {
      if (onlineSession !== session) return;
      store.online.status = status;
      if (status === 'connected') {
        closeRoomSignaling();
        store.online.busy = false;
        store.online.errorMessage = null;
        if (sessionMatchInitialized) {
          render();
          showToast('网络已恢复，继续对局');
          return;
        }
        sessionMatchInitialized = true;
        if (role === 'host') {
          if (intent === 'resume' && hasResumableOnlineMatch() && store.online.seed !== null) {
            const hostSide = store.humanSide;
            const nextMatchId = store.online.matchId + 1;
            const moves = store.state.history.map((m) => ({
              from: { row: m.from.row, col: m.from.col },
              to: { row: m.to.row, col: m.to.col },
            }));
            store.online.hostSide = hostSide;
            store.online.matchId = nextMatchId;
            store.online.peerLeft = false;
            store.online.desynced = false;
            store.online.pendingOutgoing = null;
            store.online.pendingIncoming = null;
            store.online.modalIntent = 'new';
            store.showOnlineModal = false;
            stopBrokerProbe();
            store.view = 'game';
            const variant = getGameVariant(store.state);
            session.send({
              type: 'game_resume',
              matchId: nextMatchId,
              seed: store.online.seed,
              hostSide,
              startedAt: store.gameStartedAt,
              variant,
              moves,
              posKey: positionKey(store.state),
              ...(store.online.localPlayer ? { hostPlayer: store.online.localPlayer } : {}),
            });
            if (!store.online.localPlayer) {
              void refreshLocalPlayerInfo();
            }
            render();
            showToast('已重连并恢复当前对局！');
            return;
          }

          const seed = generateMatchSeed();
          const nextMatchId = store.online.matchId + 1;
          const startedAt = new Date().toISOString();
          const hostSide = store.online.hostSideChoice;
          const variant = store.online.hostVariantChoice;
          startOnlineMatch(seed, hostSide, nextMatchId, startedAt, variant);
          session.send({
            type: 'game_start',
            matchId: nextMatchId,
            seed,
            hostSide,
            startedAt,
            variant,
            ...(store.online.localPlayer ? { hostPlayer: store.online.localPlayer } : {}),
          });
          if (!store.online.localPlayer) {
            void refreshLocalPlayerInfo();
          }
          showToast(`P2P 已直连（${variantName(variant)}），你执${hostSide === 'red' ? '红' : '黑'}`);
          return;
        }
        if (store.online.localPlayer) {
          sendLocalPlayerInfoIfConnected(store.online.matchId);
        } else {
          void refreshLocalPlayerInfo();
        }
      } else if (status === 'reconnecting') {
        if (store.mode === 'online' && store.view === 'game') {
          showToast('网络波动，正在尝试自动恢复…');
        }
      } else if (status === 'disconnected' || status === 'failed') {
        if (status === 'failed') {
          closeRoomSignaling();
        }
        store.online.busy = false;
        store.online.pendingOutgoing = null;
        store.online.pendingIncoming = null;
        if (store.mode === 'online' && store.view === 'game') {
          showToast(status === 'failed' ? 'P2P 连接失败' : '好友连接已断开');
        }
      }
      render();
    },
    onMessage: (msg) => {
      if (onlineSession !== session) return;
      handleP2PMessage(msg);
    },
    onError: (message) => {
      if (onlineSession !== session) return;
      store.online.busy = false;
      store.online.errorMessage = message;
      render();
    },
  });

  onlineSession = session;
  return session;
}

async function handleCreateHostOffer(): Promise<void> {
  if (store.online.busy) return;
  closeRoomSignaling();
  const intent =
    store.online.modalIntent === 'resume' && hasResumableOnlineMatch() ? 'resume' : 'new';
  const hostSide = intent === 'resume' ? store.humanSide : store.online.hostSideChoice;

  store.online.busy = true;
  store.online.errorMessage = null;
  store.online.generatedCode = '';
  store.online.inputCode = '';
  render();

  const session = createOnlineSession('host', intent);
  try {
    const token = await session.createHostOffer(hostSide);
    if (onlineSession !== session) return;
    store.online.generatedCode = token;
    store.online.busy = false;
    render();
  } catch (err) {
    if (onlineSession === session) {
      session.close(false);
      onlineSession = null;
      store.online.status = 'failed';
    }
    store.online.busy = false;
    store.online.errorMessage = err instanceof Error ? err.message : '生成邀请口令失败';
    render();
  }
}

async function handleAcceptGuestAnswer(): Promise<void> {
  if (store.online.busy) return;
  if (!onlineSession || store.online.role !== 'host') {
    store.online.errorMessage = '请先生成邀请口令';
    render();
    return;
  }
  const code = store.online.inputCode.trim();
  if (!code) {
    store.online.errorMessage = '请先粘贴好友发回的应答口令';
    render();
    return;
  }

  store.online.busy = true;
  store.online.errorMessage = null;
  render();

  try {
    await onlineSession.acceptGuestAnswer(code);
    store.online.busy = false;
    render();
  } catch (err) {
    store.online.busy = false;
    store.online.errorMessage = err instanceof Error ? err.message : '应答口令无效';
    render();
  }
}

async function handleJoinWithHostOffer(): Promise<void> {
  if (store.online.busy) return;
  closeRoomSignaling();
  const code = store.online.inputCode.trim();
  if (!code) {
    store.online.errorMessage = '请先粘贴房主发来的邀请口令';
    render();
    return;
  }

  const intent =
    store.online.modalIntent === 'resume' && hasResumableOnlineMatch() ? 'resume' : 'new';
  store.online.busy = true;
  store.online.errorMessage = null;
  store.online.generatedCode = '';
  render();

  const session = createOnlineSession('guest', intent);
  try {
    const { answerToken, hostSide } = await session.joinWithHostOffer(code);
    if (onlineSession !== session) return;
    store.online.hostSide = hostSide;
    store.online.generatedCode = answerToken;
    store.online.busy = false;
    render();
  } catch (err) {
    if (onlineSession === session) {
      session.close(false);
      onlineSession = null;
      store.online.status = 'failed';
    }
    store.online.busy = false;
    store.online.errorMessage = err instanceof Error ? err.message : '解析邀请口令失败';
    render();
  }
}

function handleCreateHostRoom(): void {
  if (!P2PSession.isSupported() || store.online.busy) return;
  stopBrokerProbe();
  const intent =
    store.online.modalIntent === 'resume' && hasResumableOnlineMatch() ? 'resume' : 'new';
  const hostSide = intent === 'resume' ? store.humanSide : store.online.hostSideChoice;

  clearOnlineHandshake(false);
  const code = generateRoomCode();
  store.online.role = 'host';
  store.online.roomCode = code;
  store.online.status = 'signaling';
  store.online.busy = true;
  store.online.readyBrokers = 0;
  store.online.errorMessage = null;
  render();

  const handle = startHostRoom({
    roomCode: code,
    hostSide,
    createPeer: () => createOnlineSession('host', intent),
    onBrokerReady: (count) => {
      if (roomSignaling !== handle) return;
      store.online.readyBrokers = count;
      if (store.online.status === 'signaling') {
        store.online.status = 'room_waiting';
        store.online.busy = false;
      }
      render();
    },
    onPeerJoining: () => {
      if (roomSignaling !== handle) return;
      store.online.status = 'connecting';
      store.online.busy = true;
      render();
    },
    onError: (msg) => {
      if (roomSignaling !== handle) return;
      closeRoomSignaling();
      store.online.status = 'failed';
      store.online.busy = false;
      store.online.errorMessage = msg;
      render();
    },
  });
  roomSignaling = handle;
}

function handleJoinRoomByCode(): void {
  if (!P2PSession.isSupported() || store.online.busy) return;
  const code = extractRoomCode(store.online.roomInput);
  if (!code) {
    store.online.errorMessage = '请输入有效的 6 位房间号（也支持直接粘贴邀请链接）';
    render();
    return;
  }

  const intent =
    store.online.modalIntent === 'resume' && hasResumableOnlineMatch() ? 'resume' : 'new';

  stopBrokerProbe();
  clearOnlineHandshake(false);
  store.online.role = 'guest';
  store.online.roomCode = code;
  store.online.roomInput = code;
  store.online.status = 'signaling';
  store.online.busy = true;
  store.online.readyBrokers = 0;
  store.online.errorMessage = null;
  render();

  const handle = startGuestRoom({
    roomCode: code,
    createPeer: () => createOnlineSession('guest', intent),
    onBrokerReady: (count) => {
      if (roomSignaling !== handle) return;
      store.online.readyBrokers = count;
      render();
    },
    onOfferReceived: (hostSide) => {
      if (roomSignaling !== handle) return;
      store.online.hostSide = hostSide;
      store.online.status = 'connecting';
      render();
    },
    onError: (msg) => {
      if (roomSignaling !== handle) return;
      closeRoomSignaling();
      store.online.status = 'failed';
      store.online.busy = false;
      store.online.errorMessage = msg;
      render();
    },
  });
  roomSignaling = handle;
}

function handleOnlineDrawRequest(): void {
  if (store.mode !== 'online' || !onlineSession || store.online.status !== 'connected') return;
  if (store.state.winner || store.state.draw) return;
  if (store.online.pendingOutgoing || store.online.pendingIncoming) {
    showToast('当前有待处理请求，请先完成');
    return;
  }
  const ok = onlineSession.send({ type: 'draw_request', matchId: store.online.matchId });
  if (!ok) {
    showToast('发送求和请求失败，连接可能已断开');
    return;
  }
  store.online.pendingOutgoing = 'draw';
  store.showMenu = false;
  render();
  showToast('已向对方发出求和请求');
}

function canOfferDraw(): boolean {
  if (store.state.winner || store.state.draw) return false;
  if (store.mode === 'online') {
    return (
      store.online.status === 'connected' &&
      !store.online.pendingOutgoing &&
      !store.online.pendingIncoming
    );
  }
  if (store.mode === 'pvp') {
    return store.pvpDrawOfferBy === null;
  }
  return false;
}

function canResign(): boolean {
  if (store.state.winner || store.state.draw) return false;
  if (store.mode === 'online') {
    return store.online.status === 'connected';
  }
  return store.mode === 'pvp' || store.mode === 'pve';
}

function handleOfferDraw(): void {
  if (!canOfferDraw()) return;
  store.showMenu = false;

  if (store.mode === 'online') {
    store.confirmDialog = {
      kind: 'online_draw',
      title: '确认提和',
      message: '确定向对方发送和棋请求吗？',
      confirmLabel: '确认提和',
      confirmTone: 'primary',
    };
    render();
    return;
  }

  if (store.mode === 'pvp') {
    store.pvpDrawOfferBy = store.state.turn;
    render();
    showToast(`${sideName(store.state.turn)}提议和棋，请${sideName(oppositeSide(store.state.turn))}确认`);
  }
}

function handlePvpDrawRespond(accepted: boolean): void {
  if (store.mode !== 'pvp' || !store.pvpDrawOfferBy) return;
  const proposer = store.pvpDrawOfferBy;
  store.pvpDrawOfferBy = null;
  if (accepted) {
    applyAgreedDrawState();
    showToast('双方同意和棋');
    return;
  }
  render();
  showToast(`${sideName(oppositeSide(proposer))}拒绝了和棋`);
}

function handleRequestResign(): void {
  if (!canResign()) return;
  store.showMenu = false;
  const resigningSide = store.mode === 'pvp' ? store.state.turn : store.humanSide;
  const message =
    store.mode === 'online'
      ? '确定向对方认输并结束本局吗？'
      : store.mode === 'pve'
        ? '确定认输并结束本局人机对战吗？'
        : `确定由当前行棋方（${sideName(resigningSide)}）认输并结束本局吗？`;

  store.confirmDialog = {
    kind: 'resign',
    resigningSide,
    title: '确认认输',
    message,
    confirmLabel: '确认认输',
    confirmTone: 'danger',
  };
  render();
}

function sendOnlineUndoRequest(): void {
  if (store.mode !== 'online' || !onlineSession || store.online.status !== 'connected') {
    render();
    showToast('连接已断开，无法发送悔棋请求');
    return;
  }
  const targetPly = computeUndoTargetPly(store.state, store.humanSide, store.undoStack.length);
  if (targetPly === null || !canUndo()) {
    render();
    showToast('当前无法发起悔棋');
    return;
  }
  const sent = onlineSession.send({
    type: 'undo_request',
    matchId: store.online.matchId,
    targetPly,
  });
  if (!sent) {
    render();
    showToast('发送悔棋请求失败，连接可能已断开');
    return;
  }
  store.online.pendingOutgoing = 'undo';
  render();
  showToast('已发送悔棋请求，等待对方同意');
}

function handleConfirmDialogAccept(): void {
  const dialog = store.confirmDialog;
  if (!dialog) return;
  store.confirmDialog = null;

  if (dialog.kind === 'delete_record') {
    const { recordId } = dialog;
    render();
    void gameRecordRepo.deleteRecord(recordId).then((res) => {
      const snap = gameRecordRepo.getStatusSnapshot();
      showToast(res.deletedFromCloud ? '已从云存档删除该局棋谱' : snap.message);
    });
    return;
  }

  if (store.state.winner || store.state.draw) {
    render();
    return;
  }

  if (dialog.kind === 'online_draw') {
    if (store.mode !== 'online' || !onlineSession || store.online.status !== 'connected') {
      render();
      showToast('连接已断开，无法发送求和请求');
      return;
    }
    handleOnlineDrawRequest();
    return;
  }

  if (dialog.kind === 'online_undo') {
    sendOnlineUndoRequest();
    return;
  }

  if (dialog.kind === 'resign') {
    if (store.mode === 'online') {
      if (!onlineSession || store.online.status !== 'connected') {
        render();
        showToast('连接已断开，无法发送认输');
        return;
      }
      onlineSession.send({ type: 'resign', matchId: store.online.matchId });
      applyResignState(store.humanSide);
      return;
    }
    applyResignState(dialog.resigningSide);
  }
}

function handleOnlineRematchRequest(): void {
  if (store.mode !== 'online' || !onlineSession || store.online.status !== 'connected') return;
  if (store.online.pendingOutgoing === 'rematch') return;
  if (store.online.pendingIncoming?.kind === 'rematch') {
    handleRespondIncoming(true);
    return;
  }
  const ok = onlineSession.send({ type: 'rematch_request', matchId: store.online.matchId });
  if (!ok) {
    showToast('发送失败，好友连接已断开');
    return;
  }
  store.online.pendingOutgoing = 'rematch';
  render();
  showToast('已发送再来一局邀请，等待对方确认');
}

function handleRespondIncoming(accepted: boolean): void {
  const incoming = store.online.pendingIncoming;
  if (!incoming || !onlineSession) return;
  store.online.pendingIncoming = null;

  if (incoming.kind === 'undo') {
    onlineSession.send({
      type: 'undo_response',
      matchId: store.online.matchId,
      targetPly: incoming.targetPly,
      accepted,
    });
    if (accepted) {
      rollbackToPly(incoming.targetPly);
      showToast('已同意对方悔棋');
      return;
    }
    showToast('已拒绝对方悔棋');
  } else if (incoming.kind === 'draw') {
    onlineSession.send({
      type: 'draw_response',
      matchId: store.online.matchId,
      accepted,
    });
    if (accepted) {
      applyAgreedDrawState();
      showToast('已同意和棋');
      return;
    }
    showToast('已拒绝对方求和');
  } else if (incoming.kind === 'rematch') {
    if (accepted) {
      if (store.online.role === 'host') {
        startNextOnlineRematch();
        return;
      }
      onlineSession.send({
        type: 'rematch_response',
        matchId: store.online.matchId,
        accepted: true,
      });
      showToast('已同意再来一局，等待房主开局…');
    } else {
      onlineSession.send({
        type: 'rematch_response',
        matchId: store.online.matchId,
        accepted: false,
      });
      showToast('已婉拒再来一局');
    }
  }
  render();
}

function startMode(mode: GameMode): void {
  clearToast();
  if (mode !== 'online' && (onlineSession || store.mode === 'online')) {
    resetOnlineSession(true, true);
  }
  store.mode = mode;
  store.view = 'game';
  if (mode === 'pve') {
    store.humanSide = store.pveSide;
    store.flippedView = store.humanSide === 'black';
  } else {
    store.flippedView = false;
  }
  store.showMenu = false;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  resetGame();
}

function resumeGame(): void {
  clearToast();
  store.showMenu = false;
  store.showOnlineModal = false;
  stopBrokerProbe();
  store.view = 'game';
  render();
  maybeTriggerAi();
}

function goHome(): void {
  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);
  clearToast();
  clearSelection();
  store.showMenu = false;
  store.showVictoryModal = false;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  store.view = 'home';
  render();
}

function isHumanTurn(): boolean {
  if (store.state.winner || store.state.draw) return false;
  if (store.mode === 'pvp') return true;
  if (store.mode === 'online') {
    return store.online.status === 'connected' && store.state.turn === store.humanSide;
  }
  return store.state.turn === store.humanSide;
}

function playMoveFeedback(): void {
  sound.playMove();
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  );
}

function renderStaticPieceMarkup(piece: Piece, extraClass = ''): string {
  const extra = extraClass ? ` ${extraClass}` : '';
  if (!piece.revealed) {
    const ariaLabel = piece.slotSide === 'red' ? '红方暗子' : '黑方暗子';
    return `<div class="piece dark slot-${piece.slotSide}${extra}" aria-label="${ariaLabel}"></div>`;
  }
  return `
    <div class="piece revealed owner-${piece.owner} type-${piece.type}${extra}">
      <span class="piece-char">${PIECE_LABELS[piece.owner][piece.type]}</span>
    </div>
  `;
}

function cancelActiveMoveAnimation(flushFeedback: boolean): void {
  if (moveAnimRafId !== null) {
    window.cancelAnimationFrame(moveAnimRafId);
    moveAnimRafId = null;
  }
  const prev = activeMoveAnim;
  activeMoveAnim = null;
  if (prev && flushFeedback && !prev.feedbackPlayed) {
    prev.feedbackPlayed = true;
    playMoveFeedback();
  }
}

function applyActiveMoveAnimFrame(now: number): boolean {
  const anim = activeMoveAnim;
  if (!anim) return false;
  const layer = document.querySelector<HTMLElement>('.board-move-anim-layer');
  if (!layer || layer.dataset.animId !== String(anim.id)) {
    return false;
  }

  const fromCol = toDisplayCol(anim.from.col);
  const fromRow = toDisplayRow(anim.from.row);
  const toCol = toDisplayCol(anim.to.col);
  const toRow = toDisplayRow(anim.to.row);
  const fromX = ((50 + fromCol * 100) / 900) * 100;
  const fromY = ((50 + fromRow * 100) / 1000) * 100;
  const toX = ((50 + toCol * 100) / 900) * 100;
  const toY = ((50 + toRow * 100) / 1000) * 100;

  const progress = (now - anim.startedAt) / anim.durationMs;
  const frame = sampleMoveAnimationFrame(progress, {
    dx: toCol - fromCol,
    dy: toRow - fromRow,
    wasDark: anim.wasDark,
  });

  const curX = fromX + (toX - fromX) * frame.travelT;
  const curY = fromY + (toY - fromY) * frame.travelT;

  const shadowEl = layer.querySelector<HTMLElement>('.move-anim-shadow');
  const slotEl = layer.querySelector<HTMLElement>('.move-anim-piece-slot');
  const cardEl = layer.querySelector<HTMLElement>('.move-anim-piece-card');

  if (shadowEl) {
    shadowEl.style.left = `${curX.toFixed(4)}%`;
    shadowEl.style.top = `${curY.toFixed(4)}%`;
    shadowEl.style.transform = `translate(calc(-50% + ${frame.shadowOffsetXPct.toFixed(2)}%), calc(-50% + ${frame.shadowOffsetYPct.toFixed(2)}%)) scale(${frame.shadowScale.toFixed(4)})`;
    shadowEl.style.filter = `blur(${frame.shadowBlurPx.toFixed(2)}px)`;
    shadowEl.style.opacity = frame.shadowOpacity.toFixed(3);
  }

  if (slotEl) {
    slotEl.style.left = `${curX.toFixed(4)}%`;
    slotEl.style.top = `${curY.toFixed(4)}%`;
    slotEl.style.transform = `translate(-50%, calc(-50% - ${frame.liftOffsetPct.toFixed(2)}%)) scale(${frame.scale.toFixed(4)}) rotateZ(${frame.tiltDeg.toFixed(2)}deg)`;
  }

  if (cardEl && anim.wasDark) {
    cardEl.style.transform = `rotateY(${frame.flipDeg.toFixed(2)}deg)`;
  }

  if (frame.impactReached && !anim.impactTriggered) {
    anim.impactTriggered = true;
    if (!anim.feedbackPlayed) {
      anim.feedbackPlayed = true;
      playMoveFeedback();
    }
    const boardFrame = document.querySelector<HTMLElement>('.board-frame');
    boardFrame?.classList.remove('is-move-animating');
    const ghostEl = document.querySelector<HTMLElement>('.piece-captured-ghost');
    ghostEl?.classList.add('capturing-out');

    const ring = document.createElement('span');
    ring.className = 'move-impact-ring';
    ring.style.left = `${toX.toFixed(4)}%`;
    ring.style.top = `${toY.toFixed(4)}%`;
    layer.appendChild(ring);
    const removeRing = (): void => ring.remove();
    ring.addEventListener('animationend', removeRing, { once: true });
    window.setTimeout(removeRing, 280);
  }

  if (frame.finished) {
    activeMoveAnim = null;
    moveAnimRafId = null;
    document
      .querySelectorAll<HTMLElement>('.board-hit-layer .piece.piece-anim-hidden')
      .forEach((el) => el.classList.remove('piece-anim-hidden'));
    document
      .querySelectorAll<HTMLElement>('.board-hit-layer .piece-captured-ghost')
      .forEach((el) => el.remove());
    shadowEl?.remove();
    slotEl?.remove();
    return false;
  }

  return true;
}

function tickMoveAnimation(now: number): void {
  moveAnimRafId = null;
  if (!activeMoveAnim || store.view !== 'game') return;
  const keepGoing = applyActiveMoveAnimFrame(now);
  if (keepGoing && activeMoveAnim) {
    moveAnimRafId = window.requestAnimationFrame(tickMoveAnimation);
  }
}

function syncActiveMoveAnimationDom(): void {
  const anim = activeMoveAnim;
  if (!anim || store.view !== 'game') return;
  const layer = document.querySelector<HTMLElement>('.board-move-anim-layer');
  if (!layer) return;

  if (layer.dataset.animId !== String(anim.id)) {
    layer.dataset.animId = String(anim.id);
    const frontMarkup = renderStaticPieceMarkup(anim.movingPieceBefore);
    const pieceInner = anim.wasDark
      ? `
        <div class="move-anim-piece-card">
          <div class="move-anim-face face-front">${frontMarkup}</div>
          <div class="move-anim-face face-back">${renderStaticPieceMarkup(anim.movingPieceAfter)}</div>
        </div>
      `
      : `
        <div class="move-anim-piece-card">
          <div class="move-anim-face face-front">${frontMarkup}</div>
        </div>
      `;
    layer.innerHTML = `
      <span class="move-anim-shadow"></span>
      <div class="move-anim-piece-slot">${pieceInner}</div>
    `;
  }

  applyActiveMoveAnimFrame(performance.now());
}

function executeMove(from: Coord, to: Coord, source: 'local' | 'remote' = 'local'): void {
  const movingPieceBefore = store.state.board[from.row]?.[from.col] ?? null;
  const capturedPieceBefore = store.state.board[to.row]?.[to.col] ?? null;

  cancelActiveMoveAnimation(true);

  store.undoStack.push(store.state);
  const next = applyMove(store.state, from, to);
  store.state = next;
  store.ruleWarning = getRuleWarning(next);
  clearSelection();
  store.pvpDrawOfferBy = null;
  if (next.winner || next.draw || !(store.mode === 'pve' && store.confirmDialog?.kind === 'resign')) {
    store.confirmDialog = null;
  }
  store.lastSpawnedPalaceSide = next.lastMove?.spawnedPalaceFor ?? null;
  store.lastFlippedCoord = next.lastMove?.wasDark ? { ...to } : null;
  store.animateLastMove = true;
  clearVictoryModalTimer();
  if (next.winner || next.draw) {
    store.showMenu = false;
    autoSaveFinishedGameIfNeeded(next);
    scheduleVictoryModal();
  }
  if (store.mode === 'online' && source === 'local') {
    const sent = onlineSession?.send({
      type: 'move',
      matchId: store.online.matchId,
      ply: next.moveCount,
      from,
      to,
      posKey: positionKey(next),
    });
    if (!sent) {
      showToast('走子同步失败：好友连接已断开');
    }
  }

  const movingPieceAfter = next.board[to.row]?.[to.col] ?? null;
  const shouldAnimate =
    store.view === 'game' &&
    !prefersReducedMotion() &&
    Boolean(movingPieceBefore && movingPieceAfter);

  const willTriggerAi =
    store.view === 'game' &&
    store.mode === 'pve' &&
    !next.winner &&
    !next.draw &&
    next.turn !== store.humanSide;

  if (willTriggerAi) {
    store.aiThinking = true;
  }

  if (shouldAnimate && movingPieceBefore && movingPieceAfter) {
    const durationMs = computeMoveDurationMs(from, to);
    activeMoveAnim = {
      id: ++moveAnimSeq,
      from: { ...from },
      to: { ...to },
      movingPieceBefore: { ...movingPieceBefore },
      movingPieceAfter: { ...movingPieceAfter },
      capturedPieceBefore: capturedPieceBefore ? { ...capturedPieceBefore } : null,
      wasDark: Boolean(next.lastMove?.wasDark),
      startedAt: performance.now(),
      durationMs,
      impactTriggered: false,
      feedbackPlayed: false,
    };
    moveAnimRafId = window.requestAnimationFrame(tickMoveAnimation);
  } else {
    playMoveFeedback();
  }

  render();
  maybeTriggerAi(shouldAnimate && activeMoveAnim ? activeMoveAnim.durationMs + 180 : 430);
}

function maybeTriggerAi(delayMs = 430): void {
  clearAiTimer();
  if (store.view !== 'game') return;
  if (store.mode !== 'pve') return;
  if (store.state.winner || store.state.draw) return;
  if (store.state.turn === store.humanSide) return;

  if (!store.aiThinking) {
    store.aiThinking = true;
    render();
  }

  const snapshotState = store.state;
  const snapshotDifficulty = store.difficulty;
  const minDelayMs = Math.max(430, delayMs);
  const startedAt = performance.now();

  void aiClient.requestMove(snapshotState, snapshotDifficulty).then((result) => {
    // 若思考期间已取消（悔棋/重开/切模式）或状态已变化，直接忽略
    if (
      !result ||
      store.view !== 'game' ||
      store.mode !== 'pve' ||
      store.state !== snapshotState ||
      store.state.winner ||
      store.state.draw ||
      store.state.turn === store.humanSide
    ) {
      return;
    }

    const applyAiMove = () => {
      aiTimer = null;
      if (
        store.view !== 'game' ||
        store.mode !== 'pve' ||
        store.state !== snapshotState ||
        store.state.winner ||
        store.state.draw ||
        store.state.turn === store.humanSide
      ) {
        store.aiThinking = false;
        render();
        return;
      }
      store.aiThinking = false;
      if (result.move) {
        executeMove(result.move.from, result.move.to);
      } else {
        render();
      }
    };

    const remainingDelay = minDelayMs - (performance.now() - startedAt);
    if (remainingDelay > 16) {
      aiTimer = window.setTimeout(applyAiMove, remainingDelay);
    } else {
      applyAiMove();
    }
  });
}

function canUndo(): boolean {
  if (store.mode === 'pvp') return store.undoStack.length > 0;
  if (store.mode === 'online') {
    return (
      store.online.status === 'connected' &&
      !store.online.pendingOutgoing &&
      !store.online.pendingIncoming &&
      computeUndoTargetPly(store.state, store.humanSide, store.undoStack.length) !== null
    );
  }
  return store.undoStack.some((s) => s.turn === store.humanSide);
}

function handleUndo(): void {
  if (!canUndo()) return;
  if (store.mode === 'online') {
    store.confirmDialog = {
      kind: 'online_undo',
      title: '确认悔棋',
      message: '确定向对方发送悔棋请求吗？',
      confirmLabel: '确认悔棋',
      confirmTone: 'primary',
    };
    render();
    return;
  }

  clearAiTimer();
  clearVictoryModalTimer();
  cancelActiveMoveAnimation(false);

  if (store.mode === 'pve') {
    // 人机模式回退到玩家上一回合
    while (store.undoStack.length > 0) {
      const prev = store.undoStack.pop()!;
      store.state = prev;
      if (prev.turn === store.humanSide) break;
    }
  } else {
    store.state = store.undoStack.pop()!;
  }

  clearSelection();
  store.ruleWarning = getRuleWarning(store.state);
  store.showVictoryModal = false;
  store.pvpDrawOfferBy = null;
  store.confirmDialog = null;
  store.lastSpawnedPalaceSide = null;
  store.lastFlippedCoord = null;
  render();
}

function handleCellClick(row: number, col: number): void {
  if (!isHumanTurn() || store.aiThinking) return;

  const piece = store.state.board[row][col];
  const turn = store.state.turn;

  // 若已选中棋子，且点击的是合法目标格，直接走子
  if (store.selected && store.legalTargets.some((t) => t.row === row && t.col === col)) {
    executeMove(store.selected, { row, col });
    return;
  }

  // 若已选中棋子，且点击的是因送将/未应将被禁的格，高亮威胁来源连线
  if (store.selected && store.blockedTargets.some((t) => t.row === row && t.col === col)) {
    const selPiece = store.state.board[store.selected.row][store.selected.col];
    if (selPiece) {
      const threat = getBlockedMoveThreats(store.state, selPiece, { row, col });
      if (threat) {
        store.inspectedThreat = {
          target: { row, col },
          kingPos: threat.kingPos,
          attackers: threat.attackers,
        };
        render();
        return;
      }
    }
  }

  // 选中当前回合可操控的棋子（己方明子或己方初始半场暗子）
  if (piece && getApparentSide(piece) === turn) {
    if (store.selected && store.selected.row === row && store.selected.col === col) {
      clearSelection();
    } else {
      const legal = getLegalMovesForPiece(store.state, piece);
      const pseudo = getPseudoLegalMovesForPiece(store.state, piece);
      const blocked = pseudo.filter((p) => !legal.some((l) => l.row === p.row && l.col === p.col));
      store.selected = { row, col };
      store.legalTargets = legal;
      store.blockedTargets = blocked;
      store.inspectedThreat = null;
      refreshSelectionTargetRisks();
    }
    render();
    return;
  }

  // 点击空白或不可控格取消选中
  if (store.selected) {
    clearSelection();
    render();
  }
}

function isBoardFlipped(): boolean {
  if (store.view === 'replay' && store.replay) {
    return store.replay.flippedView;
  }
  return store.flippedView;
}

function toDisplayRow(row: number): number {
  return isBoardFlipped() ? BOARD_ROWS - 1 - row : row;
}

function toDisplayCol(col: number): number {
  return isBoardFlipped() ? BOARD_COLS - 1 - col : col;
}

function renderPalaceSvg(palace: Palace, side: Side, overlap: boolean, animate: boolean): string {
  const r1 = toDisplayRow(palace.minRow);
  const r2 = toDisplayRow(palace.maxRow);
  const c1 = toDisplayCol(palace.minCol);
  const c2 = toDisplayCol(palace.maxCol);

  const minR = Math.min(r1, r2);
  const maxR = Math.max(r1, r2);
  const minC = Math.min(c1, c2);
  const maxC = Math.max(c1, c2);

  const x1 = 50 + minC * 100;
  const y1 = 50 + minR * 100;
  const x2 = 50 + maxC * 100;
  const y2 = 50 + maxR * 100;
  const inset = overlap && side === 'black' ? 7 : 0;

  const isRed = side === 'red';
  const fill = isRed ? 'rgba(181, 43, 34, 0.09)' : 'rgba(36, 53, 71, 0.10)';
  const stroke = isRed ? '#b52b22' : '#2c4a69';
  const accent = isRed ? '#d97706' : '#537ca6';
  const label = isRed ? '红帅九宫' : '黑将九宫';

  const rawBadgeX = (x1 + x2) / 2 + (overlap ? (isRed ? -48 : 48) : 0);
  const badgeX = Math.min(820, Math.max(80, rawBadgeX));
  const badgeY = minR === 0 ? y2 + 12 - inset : y1 - 12 + inset;
  const badgeW = 92;
  const badgeH = 24;

  return `
    <g class="${animate ? 'palace-anim' : ''}">
      <rect
        x="${x1 - 12 + inset}"
        y="${y1 - 12 + inset}"
        width="${x2 - x1 + 24 - inset * 2}"
        height="${y2 - y1 + 24 - inset * 2}"
        rx="12"
        fill="${fill}"
        stroke="${stroke}"
        stroke-width="3.2"
      />
      <rect
        x="${x1 - 5 + inset}"
        y="${y1 - 5 + inset}"
        width="${x2 - x1 + 10 - inset * 2}"
        height="${y2 - y1 + 10 - inset * 2}"
        rx="8"
        fill="none"
        stroke="${accent}"
        stroke-width="1.5"
        stroke-dasharray="8 6"
      />
      <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="2.2" stroke-opacity="0.68" />
      <line x1="${x2}" y1="${y1}" x2="${x1}" y2="${y2}" stroke="${stroke}" stroke-width="2.2" stroke-opacity="0.68" />
      <rect
        x="${badgeX - badgeW / 2}"
        y="${badgeY - badgeH / 2}"
        width="${badgeW}"
        height="${badgeH}"
        rx="12"
        fill="#f4e6ca"
        stroke="${stroke}"
        stroke-width="1.6"
      />
      <text
        x="${badgeX}"
        y="${badgeY + 5.5}"
        text-anchor="middle"
        font-size="16"
        font-weight="700"
        fill="${stroke}"
        font-family="STKaiti, KaiTi, serif"
      >${label}</text>
    </g>
  `;
}

function renderCornerMark(row: number, col: number): string {
  const x = 50 + col * 100;
  const y = 50 + row * 100;
  const d = 10;
  const l = 18;
  const segs: string[] = [];

  if (col > 0) {
    segs.push(`M ${x - d - l} ${y - d} L ${x - d} ${y - d} L ${x - d} ${y - d - l}`);
    segs.push(`M ${x - d - l} ${y + d} L ${x - d} ${y + d} L ${x - d} ${y + d + l}`);
  }
  if (col < BOARD_COLS - 1) {
    segs.push(`M ${x + d + l} ${y - d} L ${x + d} ${y - d} L ${x + d} ${y - d - l}`);
    segs.push(`M ${x + d + l} ${y + d} L ${x + d} ${y + d} L ${x + d} ${y + d + l}`);
  }
  return `<path d="${segs.join(' ')}" fill="none" stroke="#6e4d2d" stroke-width="2.1" />`;
}

interface ActiveThreatVisual {
  kingPos: Coord;
  attackers: Piece[];
  mode: 'inspect' | 'check' | 'capture';
}

function getActiveThreatVisual(
  state: GameState,
  threatenedPieces: ThreatenedPieceInfo[]
): ActiveThreatVisual | null {
  if (state.winner || state.draw) return null;
  if (store.inspectedThreat) {
    return {
      kingPos: store.inspectedThreat.kingPos,
      attackers: store.inspectedThreat.attackers,
      mode: 'inspect',
    };
  }
  if (state.inCheck[state.turn]) {
    const king = findRevealedKing(state.board, state.turn);
    if (!king) return null;
    const attackers = getCheckingPieces(state, state.turn);
    if (attackers.length > 0) {
      return {
        kingPos: { row: king.row, col: king.col },
        attackers,
        mode: 'check',
      };
    }
  }
  if (store.captureHintEnabled && store.selected && isHumanTurn() && !store.aiThinking) {
    const hit = threatenedPieces.find(
      (t) => t.coord.row === store.selected!.row && t.coord.col === store.selected!.col
    );
    if (hit && hit.attackers.length > 0) {
      return {
        kingPos: hit.coord,
        attackers: hit.attackers,
        mode: 'capture',
      };
    }
  }
  return null;
}

function renderThreatArrowsSvg(visual: ActiveThreatVisual): string {
  const tx = 50 + toDisplayCol(visual.kingPos.col) * 100;
  const ty = 50 + toDisplayRow(visual.kingPos.row) * 100;
  const color =
    visual.mode === 'inspect'
      ? '#c2410c'
      : visual.mode === 'capture'
        ? '#d97706'
        : '#c62828';
  const markerId =
    visual.mode === 'inspect'
      ? 'threat-arrow-inspect'
      : visual.mode === 'capture'
        ? 'threat-arrow-capture'
        : 'threat-arrow-check';

  const defs = `
    <defs>
      <marker id="${markerId}" viewBox="0 0 12 12" refX="9" refY="6" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
        <path d="M 1 1 L 11 6 L 1 11 z" fill="${color}" />
      </marker>
    </defs>
  `;

  const lines = visual.attackers
    .map((att) => {
      const sx = 50 + toDisplayCol(att.col) * 100;
      const sy = 50 + toDisplayRow(att.row) * 100;
      const dx = tx - sx;
      const dy = ty - sy;
      const len = Math.hypot(dx, dy);
      if (len < 1) return '';
      // 起止点略微缩进，避免遮挡棋子中心字
      const startPad = Math.min(34, len * 0.28);
      const endPad = Math.min(34, len * 0.28);
      const x1 = sx + (dx / len) * startPad;
      const y1 = sy + (dy / len) * startPad;
      const x2 = tx - (dx / len) * endPad;
      const y2 = ty - (dy / len) * endPad;
      return `
        <line
          class="threat-line"
          x1="${x1.toFixed(1)}"
          y1="${y1.toFixed(1)}"
          x2="${x2.toFixed(1)}"
          y2="${y2.toFixed(1)}"
          stroke="${color}"
          stroke-width="6"
          stroke-dasharray="14 9"
          stroke-linecap="round"
          marker-end="url(#${markerId})"
        />
      `;
    })
    .join('');

  return `${defs}<g class="threat-layer">${lines}</g>`;
}

function buildBoardSvg(state: GameState): string {
  const lines: string[] = [];

  // 外框双线
  lines.push(
    `<rect x="36" y="36" width="828" height="928" fill="none" stroke="#624224" stroke-width="3.8" rx="4" />`
  );
  lines.push(
    `<rect x="50" y="50" width="800" height="900" fill="none" stroke="#624224" stroke-width="2.4" />`
  );

  // 横线 (10条)
  for (let r = 1; r < BOARD_ROWS - 1; r++) {
    const y = 50 + r * 100;
    lines.push(`<line x1="50" y1="${y}" x2="850" y2="${y}" stroke="#6e4d2d" stroke-width="2" />`);
  }

  // 竖线 (中间7条在楚河汉界处断开)
  for (let c = 1; c < BOARD_COLS - 1; c++) {
    const x = 50 + c * 100;
    lines.push(`<line x1="${x}" y1="50" x2="${x}" y2="450" stroke="#6e4d2d" stroke-width="2" />`);
    lines.push(`<line x1="${x}" y1="550" x2="${x}" y2="950" stroke="#6e4d2d" stroke-width="2" />`);
  }

  // 楚河汉界文字
  lines.push(`
    <text x="255" y="514" text-anchor="middle" font-size="44" fill="#725030" fill-opacity="0.62" font-family="STKaiti, KaiTi, serif" letter-spacing="18">楚河</text>
    <text x="645" y="514" text-anchor="middle" font-size="44" fill="#725030" fill-opacity="0.62" font-family="STKaiti, KaiTi, serif" letter-spacing="18">汉界</text>
  `);

  // 炮位与兵卒位星标
  const starCoords: Array<[number, number]> = [
    [2, 1],
    [2, 7],
    [3, 0],
    [3, 2],
    [3, 4],
    [3, 6],
    [3, 8],
    [6, 0],
    [6, 2],
    [6, 4],
    [6, 6],
    [6, 8],
    [7, 1],
    [7, 7],
  ];
  for (const [r, c] of starCoords) {
    lines.push(renderCornerMark(r, c));
  }

  // 动态九宫格（红帅/黑将翻出后才绘制）
  const rp = state.palaces.red;
  const bp = state.palaces.black;
  const overlap = Boolean(
    rp &&
    bp &&
    rp.minRow <= bp.maxRow &&
    rp.maxRow >= bp.minRow &&
    rp.minCol <= bp.maxCol &&
    rp.maxCol >= bp.minCol
  );

  if (rp) {
    lines.push(
      renderPalaceSvg(rp, 'red', overlap, store.animateLastMove && store.lastSpawnedPalaceSide === 'red')
    );
  }
  if (bp) {
    lines.push(
      renderPalaceSvg(
        bp,
        'black',
        overlap,
        store.animateLastMove && store.lastSpawnedPalaceSide === 'black'
      )
    );
  }

  return `<svg class="board-svg" viewBox="0 0 900 1000" aria-hidden="true">${lines.join('')}</svg>`;
}

function buildLastMoveOverlaySvg(state: GameState): string {
  const lastMove = state.lastMove;
  if (!lastMove) return '';

  const sx = 50 + toDisplayCol(lastMove.from.col) * 100;
  const sy = 50 + toDisplayRow(lastMove.from.row) * 100;
  const tx = 50 + toDisplayCol(lastMove.to.col) * 100;
  const ty = 50 + toDisplayRow(lastMove.to.row) * 100;
  const dx = tx - sx;
  const dy = ty - sy;
  const len = Math.hypot(dx, dy);
  if (len < 1) return '';

  const ux = dx / len;
  const uy = dy / len;
  // 起点略微离开原点圆点，终点停在目标棋子外缘（半径约43），避免遮挡棋子文字
  const startPad = Math.min(16, len * 0.16);
  const endPad = Math.min(46, len * 0.44);
  const x1 = sx + ux * startPad;
  const y1 = sy + uy * startPad;
  const x2 = tx - ux * endPad;
  const y2 = ty - uy * endPad;

  const animClass = store.animateLastMove ? ' animate' : '';

  return `
    <svg class="board-svg last-move-overlay-svg${animClass}" viewBox="0 0 900 1000" aria-hidden="true">
      <defs>
        <marker id="last-move-arrowhead" viewBox="0 0 12 12" refX="9.5" refY="6" markerWidth="4.4" markerHeight="4.4" orient="auto">
          <path d="M 1 1.5 L 11 6 L 1 10.5 L 3.4 6 z" fill="#d97706" stroke="rgba(255, 250, 238, 0.85)" stroke-width="0.9" stroke-linejoin="round" />
        </marker>
      </defs>
      <g class="last-move-arrow-layer">
        <line
          class="last-move-arrow-halo"
          x1="${x1.toFixed(1)}"
          y1="${y1.toFixed(1)}"
          x2="${x2.toFixed(1)}"
          y2="${y2.toFixed(1)}"
          stroke="rgba(255, 250, 238, 0.72)"
          stroke-width="11"
          stroke-linecap="round"
        />
        <line
          class="last-move-arrow-line"
          x1="${x1.toFixed(1)}"
          y1="${y1.toFixed(1)}"
          x2="${x2.toFixed(1)}"
          y2="${y2.toFixed(1)}"
          stroke="#d97706"
          stroke-width="6.5"
          stroke-linecap="round"
          marker-end="url(#last-move-arrowhead)"
        />
      </g>
    </svg>
  `;
}

function buildThreatOverlaySvg(threatVisual: ActiveThreatVisual | null): string {
  if (!threatVisual) return '';
  return `<svg class="board-svg threat-overlay-svg" viewBox="0 0 900 1000" aria-hidden="true">${renderThreatArrowsSvg(threatVisual)}</svg>`;
}

function renderPieceHtml(
  piece: Piece,
  state: GameState,
  threatVisual: ActiveThreatVisual | null,
  isAtRisk: boolean
): string {
  const isAnimTarget = Boolean(
    activeMoveAnim &&
    activeMoveAnim.to.row === piece.row &&
    activeMoveAnim.to.col === piece.col
  );
  const isSel = store.selected?.row === piece.row && store.selected?.col === piece.col;
  const canPick = isHumanTurn() && !store.aiThinking && getApparentSide(piece) === state.turn;
  const justFlipped =
    !isAnimTarget &&
    store.animateLastMove &&
    store.lastFlippedCoord?.row === piece.row &&
    store.lastFlippedCoord?.col === piece.col;
  const isLastTo =
    state.lastMove?.to.row === piece.row && state.lastMove?.to.col === piece.col;
  const justMoved = !isAnimTarget && store.animateLastMove && isLastTo && !justFlipped;
  const isThreatAttacker = Boolean(threatVisual?.attackers.some((a) => a.id === piece.id));
  const threatMode = threatVisual?.mode ?? 'check';

  if (!piece.revealed) {
    const cls = [
      'piece',
      'dark',
      `slot-${piece.slotSide}`,
      canPick ? 'selectable' : '',
      isSel ? 'selected' : '',
      isLastTo ? 'last-moved-piece' : '',
      justMoved ? 'just-moved' : '',
      isThreatAttacker ? `threat-attacker mode-${threatMode}` : '',
      isAnimTarget ? 'piece-anim-hidden' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const ariaLabel = piece.slotSide === 'red' ? '红方暗子' : '黑方暗子';
    return `<div class="${cls}" aria-label="${ariaLabel}"></div>`;
  }

  const inCheck = piece.type === 'king' && state.inCheck[piece.owner];
  const cls = [
    'piece',
    'revealed',
    `owner-${piece.owner}`,
    `type-${piece.type}`,
    canPick ? 'selectable' : '',
    isSel ? 'selected' : '',
    isLastTo ? 'last-moved-piece' : '',
    justFlipped ? 'just-flipped' : '',
    justMoved ? 'just-moved' : '',
    inCheck ? 'in-check' : '',
    isAtRisk ? 'piece-at-risk' : '',
    isThreatAttacker ? `threat-attacker mode-${threatMode}` : '',
    isAnimTarget ? 'piece-anim-hidden' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return `
    <div class="${cls}">
      <span class="piece-char">${PIECE_LABELS[piece.owner][piece.type]}</span>
    </div>
  `;
}

function renderBoardCells(
  state: GameState,
  threatVisual: ActiveThreatVisual | null,
  threatenedPieces: ThreatenedPieceInfo[]
): string {
  const items: string[] = [];
  const lastFrom = state.lastMove?.from;
  const lastTo = state.lastMove?.to;
  const threatMap = new Map<string, ThreatenedPieceInfo>();
  for (const t of threatenedPieces) {
    threatMap.set(coordKey(t.coord), t);
  }

  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const dr = toDisplayRow(r);
      const dc = toDisplayCol(c);
      const leftPct = ((50 + dc * 100) / 900) * 100;
      const topPct = ((50 + dr * 100) / 1000) * 100;

      const piece = state.board[r][c];
      const cellThreat = piece ? threatMap.get(coordKey({ row: r, col: c })) : undefined;
      const isTarget = store.legalTargets.some((t) => t.row === r && t.col === c);
      const isBlocked = store.blockedTargets.some((t) => t.row === r && t.col === c);
      const isInspectedTarget =
        store.inspectedThreat?.target.row === r && store.inspectedThreat?.target.col === c;
      const isLastFrom = Boolean(lastFrom && lastFrom.row === r && lastFrom.col === c);
      const isLastTo = Boolean(lastTo && lastTo.row === r && lastTo.col === c);

      let inner = '';
      if (isLastFrom && !piece) {
        inner += `<span class="last-from-dot"></span>`;
      }
      if (isLastTo) {
        inner += `<span class="last-to-frame"></span>`;
      }
      if (
        activeMoveAnim &&
        !activeMoveAnim.impactTriggered &&
        activeMoveAnim.capturedPieceBefore &&
        activeMoveAnim.to.row === r &&
        activeMoveAnim.to.col === c
      ) {
        inner += renderStaticPieceMarkup(
          activeMoveAnim.capturedPieceBefore,
          'piece-captured-ghost'
        );
      }
      if (piece) {
        inner += renderPieceHtml(piece, state, threatVisual, Boolean(cellThreat));
        if (cellThreat && !isTarget && !isBlocked) {
          inner += `<span class="piece-risk-badge" title="${escapeHtml(cellThreat.reason)}">危</span>`;
        }
      }
      if (isTarget) {
        const triggerMove =
          !piece && store.selected && store.ruleWarning
            ? store.ruleWarning.triggerMoves.find(
              (m) =>
                m.from.row === store.selected!.row &&
                m.from.col === store.selected!.col &&
                m.to.row === r &&
                m.to.col === c
            )
            : undefined;
        if (triggerMove) {
          const badgeClass =
            triggerMove.winner && triggerMove.winner !== state.turn
              ? 'warn-lose'
              : triggerMove.winner === state.turn
                ? 'warn-win'
                : 'warn-draw';
          const badgeChar =
            triggerMove.winner && triggerMove.winner !== state.turn
              ? '负'
              : triggerMove.winner === state.turn
                ? '胜'
                : '和';
          const badgeTitle =
            triggerMove.winner && triggerMove.winner !== state.turn
              ? `警告：走此步将触发${triggerMove.reason}`
              : `提示：走此步将触发${triggerMove.reason}`;
          inner += `<span class="rep-target-dot ${badgeClass}" title="${badgeTitle}">${badgeChar}</span>`;
        } else {
          const risk = store.captureHintEnabled
            ? store.targetRisks.get(coordKey({ row: r, col: c }))
            : undefined;
          if (piece) {
            const isOwnDarkTarget = !piece.revealed && piece.slotSide === state.turn;
            inner += `<span class="capture-ring${isOwnDarkTarget ? ' own-dark' : ''}"></span>`;
            if (risk && risk.level !== 'safe') {
              const badgeChar = risk.level === 'danger' ? '危' : '兑';
              inner += `<span class="capture-risk-badge risk-${risk.level}" title="${escapeHtml(risk.reason)}">${badgeChar}</span>`;
            }
          } else if (risk && risk.level === 'danger') {
            inner += `<span class="move-dot risk-danger" title="${escapeHtml(risk.reason)}">危</span>`;
          } else if (risk && risk.level === 'caution') {
            inner += `<span class="move-dot risk-caution" title="${escapeHtml(risk.reason)}">兑</span>`;
          } else {
            inner += `<span class="move-dot"></span>`;
          }
        }
      } else if (isBlocked) {
        inner += `<span class="blocked-dot ${piece ? 'on-piece' : ''} ${isInspectedTarget ? 'active' : ''}" title="禁步：会导致被将军，点击查看原因">×</span>`;
      }

      items.push(`
        <div
          class="cell-hit"
          data-row="${r}"
          data-col="${c}"
          style="left:${leftPct.toFixed(4)}%;top:${topPct.toFixed(4)}%;"
        >${inner}</div>
      `);
    }
  }
  return items.join('');
}

function renderCaptureStrip(position: 'top' | 'bottom', state: GameState): string {
  const side: Side =
    position === 'top'
      ? store.flippedView
        ? 'red'
        : 'black'
      : store.flippedView
        ? 'black'
        : 'red';
  const pieces = buildCapturedDisplayItems(state, {
    capturerSide: side,
    mode: store.mode,
    viewerSide: store.humanSide,
    animateLastMove: store.animateLastMove,
  });

  const isOver = Boolean(state.winner || state.draw);
  const isActive = !isOver && state.turn === side;
  const onlinePlayer = getOnlinePlayerForSide(side);
  const fallbackTag =
    store.mode === 'pve'
      ? side === store.humanSide
        ? '我方'
        : 'AI'
      : store.mode === 'online'
        ? side === store.humanSide
          ? '我方'
          : '对手'
        : side === 'red'
          ? '红方'
          : '黑方';
  const tagHtml =
    store.mode === 'online' && onlinePlayer
      ? renderPlayerLinkHtml(onlinePlayer, fallbackTag, { className: 'side-chip-link' })
      : fallbackTag;
  const chipTitle =
    store.mode === 'online' && onlinePlayer?.uid
      ? ` title="UID: ${escapeHtml(onlinePlayer.uid)}"`
      : '';

  const peerConnDotHtml =
    store.mode === 'online' && side !== store.humanSide
      ? `<span class="conn-dot ${store.online.status === 'connected' ? 'connected' : store.online.status === 'reconnecting' ? 'reconnecting' : 'disconnected'}" title="${store.online.status === 'connected' ? 'P2P 已连接' : store.online.status === 'reconnecting' ? '网络波动，正在重连' : '连接已断开'}" aria-hidden="true"></span>`
      : '';

  const iconsHtml = pieces
    .map((p) => {
      const countBadgeHtml =
        p.count > 1 ? `<span class="captured-piece-count" aria-hidden="true">${p.count}</span>` : '';
      const lastCapturedCls = p.isLastCaptured ? 'last-captured' : '';
      const lastCapturedSuffix = p.isLastCaptured ? '（上次所吃）' : '';
      if (p.kind === 'hidden_dark') {
        const baseTitle = p.count > 1 ? `暗子 ×${p.count}` : '暗子';
        const titleText = `${baseTitle}${lastCapturedSuffix}`;
        return `
          <span
            class="captured-piece is-dark slot-${p.darkSlotSide} ${lastCapturedCls} ${p.isJustCaptured ? 'just-captured' : ''}"
            title="${titleText}"
            aria-label="${titleText}"
          >
            <span class="captured-piece-char is-dark-char" aria-hidden="true">?</span>
            ${countBadgeHtml}
          </span>
        `;
      }

      const owner = p.owner!;
      const type = p.type!;
      const sideText = owner === 'red' ? '红' : '黑';
      const label = PIECE_LABELS[owner][type];
      const baseTitle = p.count > 1 ? `${sideText}${label} ×${p.count}` : `${sideText}${label}`;
      const titleText = `${baseTitle}${lastCapturedSuffix}`;
      return `
        <span
          class="captured-piece owner-${owner} ${type === 'king' ? 'type-king' : ''} ${lastCapturedCls} ${p.isJustCaptured ? 'just-captured' : ''}"
          title="${titleText}"
          aria-label="${titleText}"
        >
          <span class="captured-piece-char">${label}</span>
          ${countBadgeHtml}
        </span>
      `;
    })
    .join('');

  const stripActionsHtml =
    position === 'bottom'
      ? `
      <div class="strip-actions">
        <button
          type="button"
          class="undo-btn strip-action-btn"
          data-action="undo"
          ${!canUndo() ? 'disabled' : ''}
          aria-label="悔棋"
          title="悔棋 (Ctrl+Z)"
        >悔棋</button>
        ${store.mode !== 'pve'
        ? `
          <button
            type="button"
            class="undo-btn strip-action-btn"
            data-action="offer-draw"
            ${!canOfferDraw() ? 'disabled' : ''}
            aria-label="提和"
            title="提议和棋"
          >提和</button>
        `
        : ''
      }
        <button
          type="button"
          class="undo-btn strip-action-btn danger"
          data-action="request-resign"
          ${!canResign() ? 'disabled' : ''}
          aria-label="认输"
          title="认输"
        >认输</button>
      </div>
    `
      : '';

  return `
    <div class="capture-strip pos-${position}">
      <span class="side-chip ${side} ${isActive ? 'is-active' : ''}"${chipTitle}>
        <span class="side-chip-dot" aria-hidden="true"></span>
        <span class="side-chip-label">${tagHtml}</span>
        ${peerConnDotHtml}
      </span>
      <div class="capture-pieces" aria-label="${sideName(side)}已吃棋子">${iconsHtml}</div>
      ${stripActionsHtml}
    </div>
  `;
}

function renderBackIconSvg(): string {
  return `
    <svg width="17" height="17" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path d="M11.2 4.2L6.4 9L11.2 13.8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
}

function renderMenuIconSvg(isOpen: boolean): string {
  if (isOpen) {
    return `
      <svg width="17" height="17" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <path d="M4.5 4.5L13.5 13.5M13.5 4.5L4.5 13.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
      </svg>
    `;
  }
  return `
    <svg width="17" height="17" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path d="M3 5H15M3 9H15M3 13H15" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    </svg>
  `;
}

function renderActionMenu(state: GameState): string {
  if (!store.showMenu) return '';
  const pool = getRemainingHiddenPool(state);
  const currentVariant = getGameVariant(state);
  const currentVariantText = variantName(currentVariant);

  if (store.mode === 'online') {
    const isConnected = store.online.status === 'connected';
    const isOver = Boolean(state.winner || state.draw);
    const connText = isConnected ? 'P2P 已连接' : '连接已断开';
    const roomMeta =
      store.online.method === 'room' && store.online.roomCode
        ? ` · 房间 ${store.online.roomCode}`
        : '';

    return `
      <div class="menu-backdrop" data-action="close-menu"></div>
      <div class="action-menu" role="menu">
        <div class="action-menu-meta">联机${roomMeta} · ${currentVariantText} · ${connText} · 第 ${state.moveCount} 步 · 余暗子 ${pool.total}</div>
        <button type="button" class="action-menu-item" role="menuitem" data-action="flip-view">翻转棋盘</button>
        ${isOver
        ? `<button type="button" class="action-menu-item primary" role="menuitem" data-action="online-rematch" ${isConnected ? '' : 'disabled'}>再来一局</button>`
        : ''
      }
        <div class="action-menu-divider"></div>
        <button type="button" class="action-menu-item" role="menuitem" data-action="toggle-capture-hint">${store.captureHintEnabled ? '吃子提示：开' : '吃子提示：关'}</button>
        <button type="button" class="action-menu-item" role="menuitem" data-action="toggle-sound">${sound.enabled ? '音效：开' : '音效：关'}</button>
        <button type="button" class="action-menu-item" role="menuitem" data-action="open-records">历史棋谱</button>
        <button type="button" class="action-menu-item" role="menuitem" data-action="open-rules">玩法规则</button>
        <div class="action-menu-divider"></div>
        <button type="button" class="action-menu-item" role="menuitem" data-action="online-disconnect">断开联机</button>
        <button type="button" class="action-menu-item" role="menuitem" data-action="go-home">返回首页</button>
      </div>
    `;
  }

  return `
    <div class="menu-backdrop" data-action="close-menu"></div>
    <div class="action-menu" role="menu">
      <div class="action-menu-meta">${currentVariantText} · 第 ${state.moveCount} 步 · 余暗子 ${pool.total}</div>
      <button type="button" class="action-menu-item" role="menuitem" data-action="flip-view">翻转棋盘</button>
      <button type="button" class="action-menu-item primary" role="menuitem" data-action="restart">重新开始</button>
      <div class="action-menu-divider"></div>
      <div class="action-menu-row">
        <span class="action-menu-label">玩法</span>
        <div class="seg-group" role="group" aria-label="游戏玩法">
          <button type="button" class="seg-btn ${store.variant === 'mixed' ? 'active' : ''}" data-action="menu-variant-mixed">全盘混洗</button>
          <button type="button" class="seg-btn ${store.variant === 'faction' ? 'active' : ''}" data-action="menu-variant-faction">阵营分洗</button>
        </div>
      </div>
      <div class="action-menu-row">
        <span class="action-menu-label">模式</span>
        <div class="seg-group" role="group" aria-label="对战模式">
          <button type="button" class="seg-btn ${store.mode === 'pve' ? 'active' : ''}" data-action="mode-pve">人机</button>
          <button type="button" class="seg-btn ${store.mode === 'pvp' ? 'active' : ''}" data-action="mode-pvp">双人</button>
        </div>
      </div>
      ${store.mode === 'pve'
      ? `
        <div class="action-menu-row">
          <span class="action-menu-label">执棋</span>
          <div class="seg-group" role="group" aria-label="选择执红或执黑">
            <button type="button" class="seg-btn ${store.humanSide === 'red' ? 'active side-red' : ''}" data-action="side-red">执红</button>
            <button type="button" class="seg-btn ${store.humanSide === 'black' ? 'active side-black' : ''}" data-action="side-black">执黑</button>
          </div>
        </div>
        <div class="action-menu-row">
          <span class="action-menu-label">难度</span>
          <div class="seg-group" role="group" aria-label="AI难度">
            <button type="button" class="seg-btn ${store.difficulty === 'easy' ? 'active' : ''}" data-action="diff-easy">入门</button>
            <button type="button" class="seg-btn ${store.difficulty === 'medium' ? 'active' : ''}" data-action="diff-medium">进阶</button>
            <button type="button" class="seg-btn ${store.difficulty === 'hard' ? 'active' : ''}" data-action="diff-hard">高手</button>
            <button type="button" class="seg-btn ${store.difficulty === 'master' ? 'active' : ''}" data-action="diff-master">大师</button>
          </div>
        </div>
      `
      : ''
    }
      <button type="button" class="action-menu-item" role="menuitem" data-action="toggle-capture-hint">${store.captureHintEnabled ? '吃子提示：开' : '吃子提示：关'}</button>
      <button type="button" class="action-menu-item" role="menuitem" data-action="toggle-sound">${sound.enabled ? '音效：开' : '音效：关'}</button>
      <button type="button" class="action-menu-item" role="menuitem" data-action="open-records">历史棋谱</button>
      <div class="action-menu-divider"></div>
      <button type="button" class="action-menu-item" role="menuitem" data-action="open-rules">玩法规则</button>
      <button type="button" class="action-menu-item" role="menuitem" data-action="go-home">返回首页</button>
    </div>
  `;
}

function renderRulesModal(): string {
  if (!store.showRulesModal) return '';
  const activeVariant =
    store.view === 'game' ? getGameVariant(store.state) : store.variant;
  const isFaction = activeVariant === 'faction';
  return `
    <div class="modal-backdrop" data-action="close-rules">
      <div class="modal-box rules-modal" data-stop-prop="true">
        <h2>动态九宫揭棋 · 玩法规则</h2>
        <ul class="rules-core-list">
          <li><strong>两种玩法</strong>：
            <br/>· <strong>全盘混洗${!isFaction ? '（当前）' : ''}</strong>：32 枚棋子（含红帅黑将）全盘随机暗置，可能翻出对方卧底，且可直接吃掉场上任意暗子（含己方半场暗子）。
            <br/>· <strong>阵营分洗${isFaction ? '（当前）' : ''}</strong>：红黑双方各自洗自己的 16 枚棋子（含红帅黑将），己方地盘只能翻出己方棋子，不可吃己方暗子，动态九宫规则完全不变。
          </li>
          <li><strong>走位翻子</strong>：暗子按初始位置走法走一步后翻开（全盘混洗下若为敌子则立即归对方所有）。</li>
          <li><strong>随机定宫</strong>：翻出红帅或黑将时，以落点为中心生成专属 3×3 九宫格（靠边角自动贴边）。</li>
          <li><strong>自由仕相</strong>：翻出的仕可全盘斜走，相可过河走田字（仍判塞象眼）。</li>
        </ul>
        <details class="rules-details">
          <summary>胜负与判和细则</summary>
          <ul>
            <li><strong>应将与将死</strong>：明将现身后不可送将、被将须应将；绝杀将死或困毙立即判负。</li>
            <li><strong>暗将盲狙与误杀</strong>：吃掉敌方暗将直接获胜；全盘混洗模式下若误吃己方暗帅/暗将直接判负（阵营分洗模式无己方卧底且不可吃己方暗子）。</li>
            <li><strong>飞将照面</strong>：双将现身后同行或同列无阻隔即构成照将，不可主动走成该局面。</li>
            <li><strong>重复与自然限着</strong>：同局面三次出现时，长将或一将一捉判负（双方长打判和），长捉与普通重复判和；连续 60 回合无吃翻判和。</li>
          </ul>
        </details>
        <div class="modal-actions">
          <button type="button" class="icon-btn primary" data-action="close-rules">知道了</button>
        </div>
      </div>
    </div>
  `;
}

function renderUpdateNoticeModal(): string {
  if (!store.showUpdateNoticeModal) return '';
  const notice = CURRENT_UPDATE_NOTICE;
  const itemsHtml = notice.items
    .map(
      (item) => `
        <li class="update-notice-item">
          <div class="update-notice-item-head">
            <span class="update-notice-tag">${escapeHtml(item.tag)}</span>
            <strong>${escapeHtml(item.title)}</strong>
          </div>
          <p class="update-notice-item-detail">${escapeHtml(item.detail)}</p>
        </li>
      `
    )
    .join('');

  return `
    <div class="modal-backdrop" data-action="close-update-notice">
      <div
        class="modal-box update-notice-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-notice-title"
        data-stop-prop="true"
      >
        <div class="update-notice-head">
          <span class="update-notice-seal" aria-hidden="true">${escapeHtml(notice.badgeText)}</span>
          <div class="update-notice-titles">
            <h2 id="update-notice-title">${escapeHtml(notice.title)}</h2>
            <p class="update-notice-subtitle">${escapeHtml(notice.subtitle)}</p>
          </div>
        </div>
        <ul class="update-notice-list">
          ${itemsHtml}
        </ul>
        <p class="update-notice-footnote">${escapeHtml(notice.footnote)}</p>
        <div class="modal-actions">
          <button type="button" class="icon-btn primary" data-action="close-update-notice">我知道了</button>
        </div>
      </div>
    </div>
  `;
}

function getShortResultReason(state: GameState): string {
  switch (state.lastEvents[0]?.kind) {
    case 'win_checkmate':
      return '绝杀';
    case 'win_exposed_king':
      return '一步斩首';
    case 'win_capture_king':
      return state.winner === 'red' ? '吃将' : '吃帅';
    case 'win_blind_king':
      return state.winner === 'red' ? '盲吃暗将' : '盲吃暗帅';
    case 'win_flying_general':
      return '飞将照面';
    case 'lose_self_king':
      return state.winner === 'red' ? '误吃己将' : '误吃己帅';
    case 'win_no_moves':
      return '困毙';
    case 'lose_perpetual_check': {
      const label = state.winReason?.includes('一将一捉') ? '一将一捉' : '长将';
      return state.winner ? `${sideName(oppositeSide(state.winner))}${label}判负` : `${label}判负`;
    }
    case 'draw_perpetual_check':
      return state.drawReason?.includes('长打') ? '双方长打' : '双方长将';
    case 'draw_perpetual_chase':
      return '长捉不变';
    case 'draw_repetition':
      return '三次重复';
    case 'draw_natural_limit':
      return '自然限着';
    case 'win_resign':
      return '认输';
    case 'draw_agreed':
      return '协议和棋';
    default:
      return '';
  }
}

function getResultPresentation(state: GameState): {
  headline: string;
  sealChar: string;
  sealClass: string;
  badgeClass: string;
} {
  if (state.draw) {
    return {
      headline: '和棋',
      sealChar: '和',
      sealClass: 'draw',
      badgeClass: 'over',
    };
  }
  if (store.mode === 'pve' || store.mode === 'online') {
    const humanWon = state.winner === store.humanSide;
    return humanWon
      ? {
        headline: '你赢了',
        sealChar: '胜',
        sealClass: 'win',
        badgeClass: 'over win',
      }
      : {
        headline: '你输了',
        sealChar: '败',
        sealClass: 'lose',
        badgeClass: 'over lose',
      };
  }
  return {
    headline: `${sideName(state.winner!)}胜`,
    sealChar: '胜',
    sealClass: state.winner!,
    badgeClass: 'over',
  };
}

function renderVictoryModal(state: GameState): string {
  if (!store.showVictoryModal || (!state.winner && !state.draw)) return '';
  const { headline, sealChar, sealClass } = getResultPresentation(state);
  const reason = getShortResultReason(state);
  const peerLabel =
    store.mode === 'online' && store.online.peerPlayer
      ? ` · 对手 ${renderPlayerLinkHtml(store.online.peerPlayer, '对手', {
          includeUid: true,
          className: 'profile-inline-link',
        })}`
      : '';
  const subtitle = `${reason ? `${reason} · ` : ''}${state.moveCount} 步${peerLabel}`;

  const onlineActionHtml =
    store.mode === 'online'
      ? store.online.status === 'connected'
        ? store.online.pendingOutgoing === 'rematch'
          ? `<button type="button" class="icon-btn primary" disabled>等待对方确认…</button>`
          : store.online.pendingIncoming?.kind === 'rematch'
            ? `<button type="button" class="icon-btn primary" data-action="online-accept-incoming">同意再来一局</button>`
            : `<button type="button" class="icon-btn primary" data-action="online-rematch">再来一局（换先）</button>`
        : `<button type="button" class="icon-btn primary" data-action="enter-online">重新联机</button>`
      : `<button type="button" class="icon-btn primary" data-action="restart">再来一局</button>`;

  const saveNoteHtml = store.records.lastAutoSaveMessage
    ? `<div class="victory-save-note tone-${store.records.lastAutoSaveStatus}">${escapeHtml(store.records.lastAutoSaveMessage)}</div>`
    : '';

  return `
    <div class="modal-backdrop" data-action="close-victory">
      <div class="modal-box victory-modal" data-stop-prop="true">
        <div class="victory-head">
          <span class="victory-seal ${sealClass}" aria-hidden="true">${sealChar}</span>
          <div class="victory-titles">
            <h2>${headline}</h2>
            <p class="victory-detail">${subtitle}</p>
          </div>
        </div>
        ${saveNoteHtml}
        <div class="modal-actions">
          <button type="button" class="icon-btn subtle" data-action="go-home">返回首页</button>
          ${state.moveCount > 0 ? `<button type="button" class="icon-btn" data-action="replay-current">复盘本局</button>` : ''}
          ${state.moveCount > 0 ? `<button type="button" class="icon-btn" data-action="share-current-replay">分享棋谱</button>` : ''}
          <button type="button" class="icon-btn" data-action="close-victory">查看棋盘</button>
          ${onlineActionHtml}
        </div>
      </div>
    </div>
  `;
}

function renderOnlineModal(): string {
  if (!store.showOnlineModal) return '';

  const supported = P2PSession.isSupported();
  const o = store.online;
  const hasLiveRoom = store.mode === 'online' && o.status === 'connected';
  const hasResumable = hasResumableOnlineMatch();
  const isResumeMode = o.modalIntent === 'resume' && hasResumable;

  const activeBanner = hasLiveRoom
    ? `
      <div class="online-active-card">
        <div class="online-active-info">
          <strong>当前已在联机对局中</strong>
          <span>本地执${store.humanSide === 'red' ? '红' : '黑'} · 第 ${store.state.moveCount} 步</span>
        </div>
        <div class="online-active-actions">
          <button type="button" class="icon-btn primary" data-action="resume-game">返回对局</button>
          <button type="button" class="icon-btn subtle" data-action="online-reset-modal">断开重连</button>
        </div>
      </div>
    `
    : isResumeMode
      ? `
        <div class="online-resume-card">
          <div class="online-active-info">
            <strong>恢复当前残局（第 ${store.state.moveCount} 步 · 你执${store.humanSide === 'red' ? '红' : '黑'}）</strong>
            <span>${o.method === 'room' ? '通过房间号重新配对后，将自动还原断线前棋盘继续对弈' : '交换 1 次口令重连后，将自动还原断线前棋盘继续对弈'}</span>
          </div>
          <div class="online-active-actions">
            <button type="button" class="icon-btn subtle" data-action="online-switch-new">改开新局</button>
          </div>
        </div>
      `
      : hasResumable
        ? `
          <div class="online-resume-card">
            <div class="online-active-info">
              <strong>检测到未完成的联机残局（第 ${store.state.moveCount} 步）</strong>
              <span>可直接续盘重连，保留原本执棋方与步数</span>
            </div>
            <div class="online-active-actions">
              <button type="button" class="icon-btn primary" data-action="online-reconnect">续盘重连</button>
            </div>
          </div>
        `
        : '';

  const statusText = (() => {
    if (o.method === 'room') {
      switch (o.status) {
        case 'signaling':
          return o.tab === 'host'
            ? '正在连接公共信令节点（约 1-3 秒）…'
            : '正在连接公共信令节点并查找房间…';
        case 'room_waiting':
          return `已接入 ${o.readyBrokers} 个公共节点，等待好友输入房间号加入…`;
        case 'connecting':
          return '好友已响应，正在建立 P2P 直连…';
        case 'connected':
          return store.mode === 'online' ? 'P2P 已直连，正在对局' : 'P2P 已直连，正在同步开局…';
        case 'reconnecting':
          return '当前网络正在尝试自动恢复中；若久未恢复可重新开房续盘';
        case 'disconnected':
          return isResumeMode
            ? '原连接已断开：重新创建或加入房间即可恢复刚才的残局'
            : '连接已断开，可重新创建或加入房间';
        case 'failed':
          return '连接未成功，可重试或改用「手动口令直连」';
        default:
          return isResumeMode
            ? '创建房间号发给对方，或输入对方房间号即可续盘重连'
            : '';
      }
    }

    if (o.busy && o.status === 'gathering') return '正在收集网络地址信息（约 1-4 秒）…';
    switch (o.status) {
      case 'waiting_answer':
        return '已生成邀请口令，请发送给好友并粘贴好友发回的应答口令';
      case 'waiting_host':
        return '已生成应答口令，请复制发回给房主，等待房主点击连接…';
      case 'connecting':
        return '正在建立 P2P 直连…';
      case 'connected':
        return store.mode === 'online' ? 'P2P 已直连，正在对局' : 'P2P 已直连，正在同步开局…';
      case 'reconnecting':
        return '当前网络正在尝试自动恢复中；若久未恢复可直接重新交换口令';
      case 'disconnected':
        return isResumeMode
          ? '原连接已断开：重新交换 1 次口令即可恢复刚才的残局'
          : '连接已断开，可重新生成口令建立房间';
      case 'failed':
        return '直连未成功，请重试或切换 Wi-Fi / 热点';
      default:
        return isResumeMode
          ? '请由一方点击「生成邀请口令」发给对方，另一方切换到「加入房间」应答即可续盘'
          : '';
    }
  })();

  let bodyHtml = '';
  if (!supported) {
    bodyHtml = `
      <div class="online-error-box">
        当前浏览器或内置窗口禁用了 WebRTC（<code>RTCPeerConnection</code>），无法建立 P2P 直连。请在系统默认浏览器中打开本页面。
      </div>
    `;
  } else if (o.method === 'room') {
    if (o.tab === 'host') {
      const canEditSide =
        !isResumeMode &&
        !o.busy &&
        o.status !== 'signaling' &&
        o.status !== 'room_waiting' &&
        o.status !== 'connecting' &&
        o.status !== 'connected';
      const hasActiveRoom =
        Boolean(o.roomCode) &&
        (o.status === 'signaling' || o.status === 'room_waiting' || o.status === 'connecting');
      const inviteUrl = o.roomCode ? buildInviteUrl(o.roomCode) : null;
      const roomMetaText =
        o.status === 'signaling'
          ? '正在连接公共信令节点…'
          : o.status === 'connecting'
            ? '好友已加入，正在建立 P2P 直连…'
            : `已接入 ${o.readyBrokers} 个公共节点 · 等待好友输入房间号`;

      bodyHtml = `
        <div class="online-step-card">
          ${isResumeMode
          ? `<p class="online-hint">续盘将保留你继续执<strong>${store.humanSide === 'red' ? '红方' : '黑方'}</strong>（第 ${store.state.moveCount} 步）。</p>`
          : `
            <div class="online-side-row">
              <span class="online-field-label">房主执棋</span>
              <div class="seg-group" role="group" aria-label="选择房主执棋方">
                <button type="button" class="seg-btn ${o.hostSideChoice === 'red' ? 'active side-red' : ''}" data-action="online-host-side-red" ${canEditSide ? '' : 'disabled'}>执红先手</button>
                <button type="button" class="seg-btn ${o.hostSideChoice === 'black' ? 'active side-black' : ''}" data-action="online-host-side-black" ${canEditSide ? '' : 'disabled'}>执黑后手</button>
              </div>
            </div>
            <div class="online-side-row">
              <span class="online-field-label">对局玩法</span>
              <div class="seg-group" role="group" aria-label="选择对局玩法">
                <button type="button" class="seg-btn ${o.hostVariantChoice === 'mixed' ? 'active' : ''}" data-action="online-host-variant-mixed" ${canEditSide ? '' : 'disabled'}>全盘混洗</button>
                <button type="button" class="seg-btn ${o.hostVariantChoice === 'faction' ? 'active' : ''}" data-action="online-host-variant-faction" ${canEditSide ? '' : 'disabled'}>阵营分洗</button>
              </div>
            </div>
          `
        }
          ${hasActiveRoom
          ? `
            <div class="room-code-display">
              <span class="room-code-value">${escapeHtml(formatRoomCodeDisplay(o.roomCode))}</span>
              <span class="room-code-meta">${roomMetaText}</span>
            </div>
            <div class="online-btn-row">
              <button type="button" class="icon-btn primary" data-action="online-copy-room">复制房间号</button>
              ${inviteUrl ? `<button type="button" class="icon-btn" data-action="online-copy-invite-link">复制邀请链接</button>` : ''}
              <button type="button" class="icon-btn subtle" data-action="online-create-room" ${o.busy || o.status === 'connecting' ? 'disabled' : ''}>更换房间号</button>
              <button type="button" class="icon-btn subtle" data-action="online-reset-modal">取消</button>
            </div>
          `
          : `
            <div class="online-btn-row">
              <button type="button" class="icon-btn primary" data-action="online-create-room" ${o.busy ? 'disabled' : ''}>
                ${isResumeMode ? '创建续盘房间号' : '创建房间号'}
              </button>
            </div>
            <p class="online-hint">点击后将生成一个 6 位数字房间号，发给好友输入即可自动直连。</p>
          `
        }
        </div>
      `;
    } else {
      const isJoining = o.status === 'signaling' || o.status === 'connecting';
      bodyHtml = `
        <div class="online-step-card">
          <div class="online-step-head">
            <span class="online-step-num">1</span>
            <span class="online-step-title">输入${isResumeMode ? '对方的续盘房间号' : '房主的 6 位房间号'}</span>
          </div>
          <input
            type="text"
            class="room-code-input"
            data-online-room-input="true"
            value="${escapeHtml(o.roomInput)}"
            placeholder="输入 6 位房间号，或粘贴邀请链接"
            autocomplete="off"
          />
          <div class="online-btn-row">
            <button type="button" class="icon-btn primary" data-action="online-join-room" ${o.busy || o.status === 'connecting' ? 'disabled' : ''}>
              ${o.status === 'connecting' ? '正在建立连接…' : o.busy ? '正在查找房间…' : isResumeMode ? '加入并恢复对局' : '加入房间'}
            </button>
            ${isJoining ? `<button type="button" class="icon-btn subtle" data-action="online-reset-modal">取消</button>` : ''}
          </div>
          <p class="online-hint">支持直接粘贴含房间号的微信/QQ 聊天消息或邀请链接。连接成功后即转为纯 P2P 直连。</p>
        </div>
      `;
    }
  } else if (o.tab === 'host') {
    const canEditSide =
      !isResumeMode &&
      !o.busy &&
      o.status !== 'waiting_answer' &&
      o.status !== 'connecting' &&
      o.status !== 'connected';
    const hasOffer = Boolean(o.generatedCode) && (o.status === 'waiting_answer' || o.status === 'connecting');
    bodyHtml = `
      <div class="online-step-card">
        <div class="online-step-head">
          <span class="online-step-num">1</span>
          <span class="online-step-title">${isResumeMode ? '生成续盘邀请口令' : '选择房主执棋并生成邀请口令'}</span>
        </div>
        ${isResumeMode
        ? `<p class="online-hint">续盘将保留你继续执<strong>${store.humanSide === 'red' ? '红方' : '黑方'}</strong>（第 ${store.state.moveCount} 步）。</p>`
        : `
          <div class="online-side-row">
            <span class="online-field-label">房主执棋</span>
            <div class="seg-group" role="group" aria-label="选择房主执棋方">
              <button type="button" class="seg-btn ${o.hostSideChoice === 'red' ? 'active side-red' : ''}" data-action="online-host-side-red" ${canEditSide ? '' : 'disabled'}>执红先手</button>
              <button type="button" class="seg-btn ${o.hostSideChoice === 'black' ? 'active side-black' : ''}" data-action="online-host-side-black" ${canEditSide ? '' : 'disabled'}>执黑后手</button>
            </div>
          </div>
          <div class="online-side-row">
            <span class="online-field-label">对局玩法</span>
            <div class="seg-group" role="group" aria-label="选择对局玩法">
              <button type="button" class="seg-btn ${o.hostVariantChoice === 'mixed' ? 'active' : ''}" data-action="online-host-variant-mixed" ${canEditSide ? '' : 'disabled'}>全盘混洗</button>
              <button type="button" class="seg-btn ${o.hostVariantChoice === 'faction' ? 'active' : ''}" data-action="online-host-variant-faction" ${canEditSide ? '' : 'disabled'}>阵营分洗</button>
            </div>
          </div>
        `
      }
        <div class="online-btn-row">
          <button type="button" class="icon-btn primary" data-action="online-create-offer" ${o.busy ? 'disabled' : ''}>
            ${o.busy && o.status === 'gathering' ? '正在生成口令…' : hasOffer ? '重新生成邀请口令' : '生成邀请口令'}
          </button>
          ${hasOffer ? `<button type="button" class="icon-btn subtle" data-action="online-reset-modal" ${o.busy ? 'disabled' : ''}>重置</button>` : ''}
        </div>
        ${o.generatedCode
        ? `
          <textarea
            class="signal-textarea signal-readonly"
            readonly
            rows="3"
            aria-label="邀请口令"
          >${escapeHtml(o.generatedCode)}</textarea>
          <div class="online-btn-row">
            <button type="button" class="icon-btn" data-action="online-copy-code">复制邀请口令发给好友</button>
          </div>
        `
        : ''
      }
      </div>

      ${hasOffer
        ? `
        <div class="online-step-card">
          <div class="online-step-head">
            <span class="online-step-num">2</span>
            <span class="online-step-title">粘贴好友发回的应答口令（JQA1-...）</span>
          </div>
          <textarea
            class="signal-textarea"
            data-online-input="true"
            rows="3"
            placeholder="在此粘贴好友发回的应答口令（支持直接粘贴整条聊天消息）"
            aria-label="粘贴好友应答口令"
          >${escapeHtml(o.inputCode)}</textarea>
          <div class="online-btn-row">
            <button type="button" class="icon-btn primary" data-action="online-accept-answer" ${o.busy || o.status === 'connecting' ? 'disabled' : ''}>
              ${o.status === 'connecting' || o.busy ? '正在建立连接…' : isResumeMode ? '确认连接并恢复对局' : '确认连接并开局'}
            </button>
          </div>
        </div>
      `
        : ''
      }
    `;
  } else {
    const guestSideText = o.hostSide === 'red' ? '黑方（后手）' : '红方（先手）';
    const hasAnswer = Boolean(o.generatedCode) && (o.status === 'waiting_host' || o.status === 'connecting' || o.status === 'connected');
    bodyHtml = `
      <div class="online-step-card">
        <div class="online-step-head">
          <span class="online-step-num">1</span>
          <span class="online-step-title">粘贴${isResumeMode ? '对方的续盘邀请口令' : '房主的邀请口令'}（JQO1-...）</span>
        </div>
        <textarea
          class="signal-textarea"
          data-online-input="true"
          rows="3"
          placeholder="在此粘贴对方发来的邀请口令（支持直接粘贴整条聊天消息）"
          aria-label="粘贴房主邀请口令"
        >${escapeHtml(o.inputCode)}</textarea>
        <div class="online-btn-row">
          <button type="button" class="icon-btn primary" data-action="online-join-offer" ${o.busy ? 'disabled' : ''}>
            ${o.busy && o.status === 'gathering' ? '正在生成应答…' : '生成应答口令'}
          </button>
          ${hasAnswer ? `<button type="button" class="icon-btn subtle" data-action="online-reset-modal" ${o.busy ? 'disabled' : ''}>重置</button>` : ''}
        </div>
      </div>

      ${hasAnswer
        ? `
        <div class="online-step-card">
          <div class="online-step-head">
            <span class="online-step-num">2</span>
            <span class="online-step-title">把应答口令发回给对方</span>
          </div>
          <p class="online-hint">对方执${o.hostSide === 'red' ? '红' : '黑'}，你将执<strong>${guestSideText}</strong>。发回口令后保持本页开启，对方点击确认即自动${isResumeMode ? '恢复对局' : '进入棋盘'}。</p>
          <textarea
            class="signal-textarea signal-readonly"
            readonly
            rows="3"
            aria-label="应答口令"
          >${escapeHtml(o.generatedCode)}</textarea>
          <div class="online-btn-row">
            <button type="button" class="icon-btn primary" data-action="online-copy-code">复制应答口令发给对方</button>
          </div>
        </div>
      `
        : ''
      }
    `;
  }

  const errorBoxHtml = o.errorMessage
    ? `
      <div class="online-error-box">
        <div>${escapeHtml(o.errorMessage)}</div>
        ${o.method === 'room'
      ? `<button type="button" class="online-error-fallback-btn" data-action="online-method-manual">改用手动口令直连</button>`
      : ''
    }
      </div>
    `
    : '';

  const modalTitle = isResumeMode
    ? '断线重连 · 恢复当前对局'
    : o.method === 'room'
      ? '好友联机 · 房间号直连'
      : '好友联机 · P2P 口令直连';

  return `
    <div class="modal-backdrop">
      <div class="modal-box online-modal" data-stop-prop="true">
        <div class="online-modal-header">
          <h2>${modalTitle}</h2>
          <button type="button" class="icon-btn subtle online-close-btn" data-action="close-online">关闭</button>
        </div>
        ${activeBanner}
        <div class="online-network-tip" role="note">
          <strong>提示：</strong>如果您不了解WebRTC联机的原理，请您和好友都使用流量
        </div>
        <div class="seg-group online-method-tabs" role="tablist" aria-label="联机方式">
          <button type="button" class="seg-btn ${o.method === 'room' ? 'active' : ''}" role="tab" aria-selected="${o.method === 'room'}" data-action="online-method-room">房间号联机（推荐）</button>
          <button type="button" class="seg-btn ${o.method === 'manual' ? 'active' : ''}" role="tab" aria-selected="${o.method === 'manual'}" data-action="online-method-manual">手动口令直连</button>
        </div>
        <div class="seg-group online-tabs" role="tablist" aria-label="联机身份">
          <button type="button" class="seg-btn ${o.tab === 'host' ? 'active' : ''}" role="tab" aria-selected="${o.tab === 'host'}" data-action="online-tab-host">${isResumeMode ? (o.method === 'room' ? '创建续盘房间' : '发起重连（生成口令）') : '创建房间'}</button>
          <button type="button" class="seg-btn ${o.tab === 'guest' ? 'active' : ''}" role="tab" aria-selected="${o.tab === 'guest'}" data-action="online-tab-guest">${isResumeMode ? (o.method === 'room' ? '加入续盘房间' : '响应重连（粘贴口令）') : '加入房间'}</button>
        </div>
        ${statusText ? `<div class="online-status-line">${statusText}</div>` : ''}
        ${shouldShowBrokerProbe(o)
      ? `<div class="online-broker-probe-slot" data-broker-probe-slot="true">${renderBrokerProbeCard(o)}</div>`
      : ''
    }
        ${errorBoxHtml}
        ${bodyHtml}
      </div>
    </div>
  `;
}

function renderHomeView(): string {
  const resumeVariantText = variantName(getGameVariant(store.state));
  const resumeMeta =
    store.mode === 'pve'
      ? `${resumeVariantText} · 人机对战 · 执${store.humanSide === 'red' ? '红' : '黑'} · 第 ${store.state.moveCount} 步`
      : store.mode === 'online'
        ? `${resumeVariantText} · 好友联机 · 执${store.humanSide === 'red' ? '红' : '黑'} · 第 ${store.state.moveCount} 步`
        : `${resumeVariantText} · 双人同屏 · 第 ${store.state.moveCount} 步`;
  const resumeHtml = hasResumableGame()
    ? `
      <div class="resume-card" role="button" tabindex="0" data-action="resume-game">
        <div class="resume-info">
          <span class="resume-title">继续对局</span>
          <span class="resume-meta">${resumeMeta}</span>
        </div>
        <span class="resume-cta">继续 →</span>
      </div>
    `
    : '';
  const variantDesc =
    store.variant === 'faction'
      ? '己方半场只翻己子、不可吃己方暗子、动态九宫'
      : '己方半场可能翻出对方子、可吃己方暗子、动态九宫';

  return `
    <div class="home-shell">
      <header class="home-hero">
        <div class="home-emblem" aria-hidden="true">
          <span class="emblem-piece red">帅</span>
          <span class="emblem-piece dark"></span>
          <span class="emblem-piece black">将</span>
        </div>
        <h1 class="home-title">动态九宫揭棋</h1>
      </header>

      ${resumeHtml}

      <section class="variant-picker-card" aria-label="选择游戏玩法">
        <div class="variant-picker-row">
          <span class="variant-picker-label">玩法规则</span>
          <div class="seg-group variant-seg-group" role="group" aria-label="选择游戏玩法">
            <button type="button" class="seg-btn ${store.variant === 'mixed' ? 'active' : ''}" data-action="variant-mixed">全盘混洗</button>
            <button type="button" class="seg-btn ${store.variant === 'faction' ? 'active' : ''}" data-action="variant-faction">阵营分洗</button>
          </div>
        </div>
        <p class="variant-picker-desc">${variantDesc}</p>
      </section>

      <section class="mode-grid" aria-label="选择对战模式">
        <div class="mode-card mode-pve" role="button" tabindex="0" data-action="enter-pve">
          <div class="mode-card-head">
            <span class="mode-seal ${store.pveSide}">${store.pveSide === 'red' ? '帅' : '将'}</span>
            <div class="mode-card-titles">
              <h2>人机对战</h2>
              <p class="mode-desc">${store.pveSide === 'red' ? '执红先手' : '执黑后手'} · 对阵 AI</p>
            </div>
          </div>
          <div class="home-diff-row" data-stop-card="true">
            <span class="home-diff-label">执棋</span>
            <div class="seg-group home-side-group" role="group" aria-label="选择执红或执黑">
              <button type="button" class="seg-btn ${store.pveSide === 'red' ? 'active side-red' : ''}" data-action="home-side-red">执红先手</button>
              <button type="button" class="seg-btn ${store.pveSide === 'black' ? 'active side-black' : ''}" data-action="home-side-black">执黑后手</button>
            </div>
          </div>
          <div class="home-diff-row" data-stop-card="true">
            <span class="home-diff-label">难度</span>
            <div class="seg-group home-diff-group" role="group" aria-label="选择AI难度">
              <button type="button" class="seg-btn ${store.difficulty === 'easy' ? 'active' : ''}" data-action="diff-easy">入门</button>
              <button type="button" class="seg-btn ${store.difficulty === 'medium' ? 'active' : ''}" data-action="diff-medium">进阶</button>
              <button type="button" class="seg-btn ${store.difficulty === 'hard' ? 'active' : ''}" data-action="diff-hard">高手</button>
              <button type="button" class="seg-btn ${store.difficulty === 'master' ? 'active' : ''}" data-action="diff-master">大师</button>
            </div>
          </div>
          <div class="mode-cta">开始对局</div>
        </div>

        <div class="mode-card mode-pvp" role="button" tabindex="0" data-action="enter-pvp">
          <div class="mode-card-head">
            <span class="mode-seal black">将</span>
            <div class="mode-card-titles">
              <h2>双人同屏</h2>
              <p class="mode-desc">本地轮流执棋</p>
            </div>
          </div>
          <div class="mode-cta">开始对局</div>
        </div>

        <div class="mode-card mode-online" role="button" tabindex="0" data-action="enter-online">
          <div class="mode-card-head">
            <span class="mode-seal online">联</span>
            <div class="mode-card-titles">
              <h2>好友联机</h2>
              <p class="mode-desc">房间号快速联机 · 支持离线口令直连</p>
            </div>
          </div>
          <div class="mode-cta">创建 / 加入房间</div>
        </div>
      </section>

      ${renderHomeRecordsBanner()}

      <footer class="home-footer">
        <button type="button" class="icon-btn" data-action="open-rules">玩法规则</button>
        <button type="button" class="icon-btn" data-action="open-update-notice">更新日志</button>
        <button type="button" class="icon-btn" data-action="toggle-sound">${sound.enabled ? '音效: 开' : '音效: 关'}</button>
      </footer>
    </div>
  `;
}

function renderHomeRecordsBanner(): string {
  const summaries = gameRecordRepo.getCachedSummaries();
  const snap = gameRecordRepo.getStatusSnapshot();
  const countText =
    summaries.length > 0
      ? `已记录 ${summaries.length}/${DEFAULT_MAX_RECORDS} 局`
      : `完局自动记录（最多 ${DEFAULT_MAX_RECORDS} 局）`;
  const envTag =
    snap.status === 'syncing'
      ? '云端加载中'
      : snap.status === 'not_logged_in'
        ? '未登录B站'
        : snap.env === 'toy_preview'
          ? '预览只读'
          : 'B站云存档';
  const badgeTone =
    snap.env === 'toy' && snap.status === 'synced'
      ? 'cloud'
      : snap.status === 'syncing'
        ? 'syncing'
        : 'local';

  return `
    <div class="records-entry-card" role="button" tabindex="0" data-action="open-records">
      <div class="records-entry-left">
        <span class="mode-seal records-seal" aria-hidden="true">谱</span>
        <div class="records-entry-info">
          <div class="records-entry-title-row">
            <span class="records-entry-title">我的棋谱</span>
            <span class="cloud-pill tone-${badgeTone}">${envTag}</span>
          </div>
          <span class="records-entry-meta">${countText} · 支持逐步复盘与暗子透视</span>
        </div>
      </div>
      <span class="resume-cta">查看 →</span>
    </div>
  `;
}

function renderRecordsModal(): string {
  if (!store.records.showModal) return '';
  const allSummaries = gameRecordRepo.getCachedSummaries();
  const snap = gameRecordRepo.getStatusSnapshot();
  const filter = store.records.filter;
  const favoriteCount = allSummaries.filter((item) => Boolean(item.favorite)).length;
  const filtered: GameRecordSummary[] = getFilteredRecordSummaries(allSummaries, filter);
  const batchMode = store.records.batchMode;
  const batchExporting = store.records.batchExporting;
  const batchProgress = store.records.batchExportProgress;
  const validIdSet = new Set(allSummaries.map((item) => item.id));
  const selectedSet = new Set(store.records.selectedIds.filter((id) => validIdSet.has(id)));
  const selectedTotalCount = selectedSet.size;
  const selectedInFilterCount = filtered.filter((item) => selectedSet.has(item.id)).length;
  const allFilteredSelected =
    filtered.length > 0 && selectedInFilterCount === filtered.length;
  const hasSelectedOnlinePlayers = allSummaries.some(
    (item) =>
      selectedSet.has(item.id) &&
      item.mode === 'online' &&
      Boolean(item.redPlayer || item.blackPlayer)
  );

  let winCount = 0;
  let loseCount = 0;
  let drawCount = 0;
  for (const item of filtered) {
    if (item.draw) {
      drawCount++;
    } else if (item.winner && (item.mode === 'pve' || item.mode === 'online')) {
      if (item.winner === item.humanSide) winCount++;
      else loseCount++;
    }
  }
  const hasPersonalRecord = filtered.some(
    (item) => (item.mode === 'pve' || item.mode === 'online') && (item.winner || item.draw)
  );
  const capacityText =
    filter === 'all'
      ? favoriteCount > 0
        ? `共 ${allSummaries.length} 局（收藏 ${favoriteCount}）`
        : `已存 ${allSummaries.length} / ${DEFAULT_MAX_RECORDS} 局`
      : `该分类 ${filtered.length} 局（总计 ${allSummaries.length}/${DEFAULT_MAX_RECORDS}）`;
  const statsText = hasPersonalRecord
    ? `${capacityText} · 胜 ${winCount} / 负 ${loseCount} / 和 ${drawCount}`
    : capacityText;
  const isAtLimit = allSummaries.length >= DEFAULT_MAX_RECORDS;
  const limitHintText = isAtLimit
    ? `已达存储上限（${DEFAULT_MAX_RECORDS} 局），下次完局将自动清除最早的未收藏棋谱（已收藏棋谱不会删除）。`
    : `最多保留 ${DEFAULT_MAX_RECORDS} 局，超出后仅清除最早的未收藏棋谱，已收藏棋谱永久保留。`;

  const statusTone =
    snap.status === 'synced'
      ? 'synced'
      : snap.status === 'syncing'
        ? 'syncing'
        : snap.status === 'rate_limited' || snap.status === 'error'
          ? 'warn'
          : 'neutral';

  const emptyTitle =
    allSummaries.length === 0
      ? '还没有对局棋谱'
      : filter === 'favorite'
        ? '还没有收藏棋谱'
        : '该分类下暂无棋谱';
  const emptyDesc =
    filter === 'favorite' && allSummaries.length > 0
      ? '点击棋谱卡片上的「☆ 收藏」即可保留该局棋谱，超出上限也不会被自动删除。'
      : `完成任意对局后将自动保存棋谱至哔哩哔哩云存档，最多保留最近 ${DEFAULT_MAX_RECORDS} 局，已收藏棋谱不受上限限制。`;

  const listHtml =
    filtered.length === 0
      ? `
        <div class="records-empty">
          <div class="records-empty-title">${emptyTitle}</div>
          <p class="records-empty-desc">${emptyDesc}</p>
        </div>
      `
      : filtered
        .map((item) => {
          const outcome = formatRecordOutcome(item);
          const title = formatRecordTitle(item);
          const metaLine = formatRecordMetaLine(item);
          const timeText = formatRecordTimestamp(item.endedAt);
          const isLoading = store.records.loadingDetailId === item.id;
          const isFavorite = Boolean(item.favorite);
          const isTogglingFav = store.records.togglingFavoriteId === item.id;
          const isSelected = batchMode && selectedSet.has(item.id);
          const playerUidParts: string[] = [];
          if (item.mode === 'online') {
            if (item.redPlayer?.uid) {
              playerUidParts.push(
                `红: ${renderPlayerLinkHtml(item.redPlayer, '红方', {
                  includeUid: true,
                  className: 'profile-inline-link',
                })}`
              );
            }
            if (item.blackPlayer?.uid) {
              playerUidParts.push(
                `黑: ${renderPlayerLinkHtml(item.blackPlayer, '黑方', {
                  includeUid: true,
                  className: 'profile-inline-link',
                })}`
              );
            }
          }
          const playerLineHtml =
            playerUidParts.length > 0
              ? `<div class="record-item-players">${playerUidParts.join(' · ')}</div>`
              : '';
          return `
            <article class="record-item${isFavorite ? ' is-favorite' : ''}${batchMode ? ' is-batch-mode' : ''}${isSelected ? ' is-selected' : ''}" data-record-id="${escapeHtml(item.id)}">
              <div
                class="record-item-main"
                role="${batchMode ? 'checkbox' : 'button'}"
                ${batchMode ? `aria-checked="${isSelected}"` : ''}
                tabindex="0"
                data-action="${batchMode ? 'toggle-select-record' : 'replay-record'}"
                data-record-id="${escapeHtml(item.id)}"
              >
                ${batchMode
                  ? `<span class="record-select-box${isSelected ? ' checked' : ''}" aria-hidden="true">${isSelected ? '✓' : ''}</span>`
                  : ''
                }
                <span class="record-seal ${outcome.sealClass}" aria-hidden="true">${outcome.sealChar}</span>
                <div class="record-item-info">
                  <div class="record-item-head">
                    <span class="record-item-title">${escapeHtml(title)}</span>
                    ${isFavorite ? '<span class="record-fav-badge">★ 收藏</span>' : ''}
                  </div>
                  ${playerLineHtml}
                  <div class="record-item-meta">${escapeHtml(metaLine)}</div>
                  <div class="record-item-time">${escapeHtml(timeText)}</div>
                </div>
              </div>
              ${batchMode
                ? ''
                : `<div class="record-item-actions">
                ${snap.env === 'toy'
                  ? `<button
                      type="button"
                      class="icon-btn subtle record-btn record-btn-fav${isFavorite ? ' active' : ''}"
                      data-action="toggle-favorite-record"
                      data-record-id="${escapeHtml(item.id)}"
                      aria-pressed="${isFavorite}"
                      ${isTogglingFav ? 'disabled' : ''}
                    >${isTogglingFav ? '同步中…' : isFavorite ? '★ 已收藏' : '☆ 收藏'}</button>`
                  : ''
                }
                <button
                  type="button"
                  class="icon-btn primary record-btn"
                  data-action="replay-record"
                  data-record-id="${escapeHtml(item.id)}"
                  ${isLoading ? 'disabled' : ''}
                >${isLoading ? '加载中…' : '复盘'}</button>
                ${snap.env === 'toy'
                  ? `<button
                      type="button"
                      class="icon-btn subtle record-btn record-btn-del"
                      data-action="delete-record"
                      data-record-id="${escapeHtml(item.id)}"
                      aria-label="删除该局棋谱"
                    >删除</button>`
                  : ''
                }
              </div>`
              }
            </article>
          `;
        })
        .join('');

  return `
    <div class="modal-backdrop" data-action="close-records">
      <div class="modal-box records-modal" data-stop-prop="true" role="dialog" aria-modal="true" aria-labelledby="records-modal-title">
        <div class="records-modal-header">
          <div class="records-header-left">
            <h2 id="records-modal-title">历史棋谱</h2>
            <span class="records-stats-sub">${statsText}</span>
          </div>
          <div class="records-header-actions">
            ${allSummaries.length > 0
              ? `<button type="button" class="icon-btn record-sync-btn${batchMode ? ' active' : ''}" data-action="toggle-batch-export" ${batchExporting ? 'disabled' : ''}>${batchMode ? '取消多选' : '批量导出'}</button>`
              : ''
            }
            ${snap.env !== 'unavailable'
              ? `<button type="button" class="icon-btn record-sync-btn" data-action="refresh-records" ${snap.status === 'syncing' || batchExporting ? 'disabled' : ''}>${snap.status === 'syncing' ? '刷新中…' : '刷新'}</button>`
              : ''
            }
            <button type="button" class="icon-btn subtle online-close-btn" data-action="close-records">关闭</button>
          </div>
        </div>

        <div class="records-cloud-bar tone-${statusTone}" role="status">
          <span class="records-cloud-dot" aria-hidden="true"></span>
          <span class="records-cloud-text">${escapeHtml(snap.message)}</span>
        </div>

        <div class="seg-group records-filter-tabs" role="tablist" aria-label="按对局模式筛选棋谱">
          <button type="button" class="seg-btn ${filter === 'all' ? 'active' : ''}" role="tab" aria-selected="${filter === 'all'}" data-action="records-filter-all">全部</button>
          <button type="button" class="seg-btn ${filter === 'favorite' ? 'active' : ''}" role="tab" aria-selected="${filter === 'favorite'}" data-action="records-filter-favorite">收藏</button>
          <button type="button" class="seg-btn ${filter === 'pve' ? 'active' : ''}" role="tab" aria-selected="${filter === 'pve'}" data-action="records-filter-pve">人机</button>
          <button type="button" class="seg-btn ${filter === 'pvp' ? 'active' : ''}" role="tab" aria-selected="${filter === 'pvp'}" data-action="records-filter-pvp">双人</button>
          <button type="button" class="seg-btn ${filter === 'online' ? 'active' : ''}" role="tab" aria-selected="${filter === 'online'}" data-action="records-filter-online">联机</button>
        </div>

        ${batchMode
          ? `<div class="records-batch-bar">
              <div class="records-batch-row">
                <span class="records-batch-count">
                  已选 <strong>${selectedTotalCount}</strong> 局${filter !== 'all' ? `（当前分类 ${selectedInFilterCount}/${filtered.length}）` : ` / ${allSummaries.length}`}
                </span>
                <div class="records-batch-select-btns">
                  <button type="button" class="icon-btn subtle record-batch-mini" data-action="batch-select-all" ${filtered.length === 0 || allFilteredSelected || batchExporting ? 'disabled' : ''}>全选当前</button>
                  <button type="button" class="icon-btn subtle record-batch-mini" data-action="batch-select-invert" ${filtered.length === 0 || batchExporting ? 'disabled' : ''}>反选</button>
                  <button type="button" class="icon-btn subtle record-batch-mini" data-action="batch-select-clear" ${selectedTotalCount === 0 || batchExporting ? 'disabled' : ''}>清空</button>
                </div>
              </div>
              ${hasSelectedOnlinePlayers
                ? `<label class="records-batch-privacy">
                    <input type="checkbox" data-action="toggle-batch-export-players" ${store.records.includePlayersInExport ? 'checked' : ''} ${batchExporting ? 'disabled' : ''} />
                    <span>包含联机对局双方昵称与 UID（默认脱敏剔除）</span>
                  </label>`
                : ''
              }
              <div class="records-batch-export-btns">
                <button type="button" class="icon-btn primary record-batch-export-btn" data-action="batch-export-download" ${selectedTotalCount === 0 || batchExporting ? 'disabled' : ''}>${batchExporting && batchProgress ? `正在拉取 ${batchProgress.loaded}/${batchProgress.total}…` : `下载 JSON (${selectedTotalCount})`}</button>
                <button type="button" class="icon-btn record-batch-export-btn" data-action="batch-export-copy" ${selectedTotalCount === 0 || batchExporting ? 'disabled' : ''}>复制 JSON</button>
              </div>
            </div>`
          : ''
        }

        <div class="records-list">${listHtml}</div>
        <p class="records-limit-hint${isAtLimit ? ' is-full' : ''}">${limitHintText}</p>
      </div>
    </div>
  `;
}

function renderReplayPieceHtml(piece: Piece, state: GameState, revealDark: boolean): string {
  const isLastTo =
    state.lastMove?.to.row === piece.row && state.lastMove?.to.col === piece.col;

  if (!piece.revealed) {
    if (revealDark) {
      const cls = [
        'piece',
        'revealed',
        `owner-${piece.owner}`,
        `type-${piece.type}`,
        'xray-dark',
        isLastTo ? 'last-moved-piece' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const ariaLabel = `${piece.slotSide === 'red' ? '红' : '黑'}方暗子（实为${piece.owner === 'red' ? '红' : '黑'}${PIECE_LABELS[piece.owner][piece.type]}）`;
      return `
        <div class="${cls}" aria-label="${ariaLabel}">
          <span class="piece-char">${PIECE_LABELS[piece.owner][piece.type]}</span>
        </div>
      `;
    }
    const cls = [
      'piece',
      'dark',
      `slot-${piece.slotSide}`,
      isLastTo ? 'last-moved-piece' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const ariaLabel = piece.slotSide === 'red' ? '红方暗子' : '黑方暗子';
    return `<div class="${cls}" aria-label="${ariaLabel}"></div>`;
  }

  const inCheck = piece.type === 'king' && state.inCheck[piece.owner];
  const cls = [
    'piece',
    'revealed',
    `owner-${piece.owner}`,
    `type-${piece.type}`,
    isLastTo ? 'last-moved-piece' : '',
    inCheck ? 'in-check' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return `
    <div class="${cls}">
      <span class="piece-char">${PIECE_LABELS[piece.owner][piece.type]}</span>
    </div>
  `;
}

function renderReplayBoardCells(state: GameState, revealDark: boolean): string {
  const items: string[] = [];
  const lastFrom = state.lastMove?.from;
  const lastTo = state.lastMove?.to;

  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const dr = toDisplayRow(r);
      const dc = toDisplayCol(c);
      const leftPct = ((50 + dc * 100) / 900) * 100;
      const topPct = ((50 + dr * 100) / 1000) * 100;
      const piece = state.board[r][c];
      const isLastFrom = Boolean(lastFrom && lastFrom.row === r && lastFrom.col === c);
      const isLastTo = Boolean(lastTo && lastTo.row === r && lastTo.col === c);

      let inner = '';
      if (isLastFrom && !piece) {
        inner += `<span class="last-from-dot"></span>`;
      }
      if (isLastTo) {
        inner += `<span class="last-to-frame"></span>`;
      }
      if (piece) {
        inner += renderReplayPieceHtml(piece, state, revealDark);
      }

      items.push(`
        <div
          class="cell-hit replay-cell"
          style="left:${leftPct.toFixed(4)}%;top:${topPct.toFixed(4)}%;"
        >${inner}</div>
      `);
    }
  }
  return items.join('');
}

function renderReplayCaptureStrip(
  position: 'top' | 'bottom',
  state: GameState,
  replay: ReplayStoreState
): string {
  const side: Side =
    position === 'top'
      ? replay.flippedView
        ? 'red'
        : 'black'
      : replay.flippedView
        ? 'black'
        : 'red';
  const pieces = buildCapturedDisplayItems(state, {
    capturerSide: side,
    mode: replay.revealDark ? 'pvp' : replay.record.mode,
    viewerSide: replay.record.humanSide,
    animateLastMove: false,
  });

  const isOver = Boolean(state.winner || state.draw);
  const isActive = !isOver && state.turn === side;
  const replayPlayer =
    replay.record.mode === 'online'
      ? side === 'red'
        ? replay.record.redPlayer
        : replay.record.blackPlayer
      : undefined;
  const fallbackTag =
    replay.record.mode === 'pve'
      ? side === replay.record.humanSide
        ? '我方'
        : 'AI'
      : replay.record.mode === 'online'
        ? side === replay.record.humanSide
          ? '我方'
          : '对手'
        : side === 'red'
          ? '红方'
          : '黑方';
  const tagHtml =
    replay.record.mode === 'online' && replayPlayer
      ? renderPlayerLinkHtml(replayPlayer, fallbackTag, { className: 'side-chip-link' })
      : fallbackTag;
  const chipTitle =
    replay.record.mode === 'online' && replayPlayer?.uid
      ? ` title="UID: ${escapeHtml(replayPlayer.uid)}"`
      : '';

  const iconsHtml = pieces
    .map((p) => {
      const countBadgeHtml =
        p.count > 1 ? `<span class="captured-piece-count" aria-hidden="true">${p.count}</span>` : '';
      const lastCapturedCls = p.isLastCaptured ? 'last-captured' : '';
      if (p.kind === 'hidden_dark') {
        return `
          <span class="captured-piece is-dark slot-${p.darkSlotSide} ${lastCapturedCls}" title="暗子">
            <span class="captured-piece-char is-dark-char" aria-hidden="true">?</span>
            ${countBadgeHtml}
          </span>
        `;
      }
      const owner = p.owner!;
      const type = p.type!;
      const label = PIECE_LABELS[owner][type];
      return `
        <span class="captured-piece owner-${owner} ${type === 'king' ? 'type-king' : ''} ${lastCapturedCls}" title="${owner === 'red' ? '红' : '黑'}${label}">
          <span class="captured-piece-char">${label}</span>
          ${countBadgeHtml}
        </span>
      `;
    })
    .join('');

  return `
    <div class="capture-strip pos-${position}">
      <span class="side-chip ${side} ${isActive ? 'is-active' : ''}"${chipTitle}>
        <span class="side-chip-dot" aria-hidden="true"></span>
        <span class="side-chip-label">${tagHtml}</span>
      </span>
      <div class="capture-pieces" aria-label="${sideName(side)}已吃棋子">${iconsHtml}</div>
    </div>
  `;
}

function renderReplayView(replay: ReplayStoreState): string {
  const maxPly = Math.max(0, replay.timeline.length - 1);
  const state = replay.timeline[replay.ply] ?? replay.timeline[0];
  const isAtStart = replay.ply <= 0;
  const isAtEnd = replay.ply >= maxPly;
  const cloudSnap = gameRecordRepo.getStatusSnapshot();
  const cachedInCloud =
    cloudSnap.env === 'toy'
      ? gameRecordRepo.getCachedSummaries().find((item) => item.id === replay.record.id)
      : undefined;
  const isFavorite = Boolean(cachedInCloud?.favorite ?? replay.record.favorite);
  const isTogglingFav = store.records.togglingFavoriteId === replay.record.id;

  return `
    <div class="app-shell game-shell replay-shell">
      <main class="board-stage">
        <header class="game-topbar">
          <button
            type="button"
            class="nav-icon-btn"
            data-action="replay-exit"
            aria-label="退出复盘"
            title="退出复盘"
          >${renderBackIconSvg()}</button>

          <div class="topbar-center">
            <span class="turn-badge replay-badge">复盘 ${replay.ply}/${maxPly}</span>
            ${replay.record.variant === 'faction'
              ? '<span class="variant-pill">阵营分洗</span>'
              : ''
            }
          </div>

          <div class="topbar-right replay-top-actions">
            ${cachedInCloud
              ? `<button
                  type="button"
                  class="replay-mini-btn replay-fav-btn ${isFavorite ? 'active' : ''}"
                  data-action="toggle-favorite-record"
                  data-record-id="${escapeHtml(replay.record.id)}"
                  aria-pressed="${isFavorite}"
                  title="${isFavorite ? '取消收藏棋谱' : '收藏棋谱（超上限不删除）'}"
                  ${isTogglingFav ? 'disabled' : ''}
                >${isFavorite ? '★ 已收藏' : '☆ 收藏'}</button>`
              : ''
            }
            <button
              type="button"
              class="replay-mini-btn"
              data-action="replay-share"
              title="复制复盘分享链接"
            >分享</button>
            <button
              type="button"
              class="replay-mini-btn ${replay.revealDark ? 'active' : ''}"
              data-action="replay-toggle-xray"
              title="切换暗子透视视角"
            >${replay.revealDark ? '透视:开' : '透视:关'}</button>
            <button
              type="button"
              class="replay-mini-btn"
              data-action="replay-flip"
              title="翻转棋盘"
            >翻转</button>
          </div>
        </header>

        ${renderReplayCaptureStrip('top', state, replay)}

        <div class="board-frame">
          <div class="board-inner">
            ${buildBoardSvg(state)}
            <div class="board-hit-layer">
              ${renderReplayBoardCells(state, replay.revealDark)}
            </div>
            ${buildLastMoveOverlaySvg(state)}
          </div>
        </div>

        ${renderReplayCaptureStrip('bottom', state, replay)}

        <section class="replay-controls" aria-label="棋谱复盘控制栏">
          <div class="replay-btn-row">
            <button type="button" class="replay-ctrl-btn" data-action="replay-first" ${isAtStart ? 'disabled' : ''} title="回到开局 (Home)">|&lt;</button>
            <button type="button" class="replay-ctrl-btn" data-action="replay-prev" ${isAtStart ? 'disabled' : ''} title="上一步 (←)">&lt;</button>
            <button type="button" class="replay-ctrl-btn primary" data-action="replay-toggle-play" ${maxPly === 0 ? 'disabled' : ''} title="自动播放/暂停 (Space)">${replay.autoPlaying ? '暂停' : '播放'}</button>
            <button type="button" class="replay-ctrl-btn" data-action="replay-next" ${isAtEnd ? 'disabled' : ''} title="下一步 (→)">&gt;</button>
            <button type="button" class="replay-ctrl-btn" data-action="replay-last" ${isAtEnd ? 'disabled' : ''} title="跳到终局 (End)">&gt;|</button>
          </div>
        </section>
      </main>
    </div>
  `;
}

function getRuleWarningCopy(
  state: GameState,
  warning: RuleWarning
): { tag: string; text: string } {
  const actorLabel = (side: Side): string => {
    if (store.mode === 'pve') {
      return side === store.humanSide ? '你' : 'AI';
    }
    if (store.mode === 'online') {
      return side === store.humanSide ? '你' : '对手';
    }
    return sideName(side);
  };

  if (warning.urgency === 'imminent') {
    switch (warning.kind) {
      case 'lose_perpetual_check': {
        const loser = warning.losingSide ?? state.turn;
        const loserLabel = actorLabel(loser);
        const perpLabel = warning.perpetualLabel ?? '长将';
        const actionDesc = perpLabel === '一将一捉' ? '重复一将一捉' : '重复将军';
        if (loser === state.turn) {
          return {
            tag: `${perpLabel}警告`,
            text: `本步若继续${actionDesc}，将立即判${loserLabel}负`,
          };
        }
        return {
          tag: `${perpLabel}警告`,
          text: `${loserLabel}${perpLabel}已达上限，本步重复将判${loserLabel}负`,
        };
      }
      case 'draw_perpetual_check':
        return {
          tag: '即将判和',
          text: '本步若继续重复，将触发双方长将判和',
        };
      case 'draw_perpetual_chase':
        return {
          tag: '即将判和',
          text: `本步若继续重复，将触发${warning.chaseActor ?? '长捉'}判和`,
        };
      case 'draw_repetition':
        return {
          tag: '即将判和',
          text: '本步若继续重复，将触发三次重复判和',
        };
      case 'draw_natural_limit':
        return {
          tag: '自然限着',
          text: '本步若无吃子或翻子，将触发自然限着判和',
        };
    }
  }

  const count = warning.repetitionCount ?? REPETITION_LIMIT - 1;
  switch (warning.kind) {
    case 'lose_perpetual_check': {
      const loser = warning.losingSide ?? state.turn;
      const loserLabel = actorLabel(loser);
      const perpLabel = warning.perpetualLabel ?? '长将';
      const actionDesc = perpLabel === '一将一捉' ? '一将一捉' : '重复将军';
      return {
        tag: `${perpLabel}预警`,
        text: `${loserLabel}已${actionDesc} ${count}/${REPETITION_LIMIT} 次，继续重复将判${loserLabel}负`,
      };
    }
    case 'draw_perpetual_check':
      return {
        tag: '长将预警',
        text: `双方已重复将军 ${count}/${REPETITION_LIMIT} 次，继续重复将判和`,
      };
    case 'draw_perpetual_chase':
      return {
        tag: '长捉提示',
        text: `${warning.chaseActor ?? '长捉'}（${count}/${REPETITION_LIMIT}），再重复 1 次将判和`,
      };
    case 'draw_repetition':
      return {
        tag: '重复提示',
        text: `局面已重复 ${count}/${REPETITION_LIMIT} 次，再重复 1 次将判和`,
      };
    case 'draw_natural_limit':
      return {
        tag: '自然限着',
        text: `再走 ${warning.remainingPlies ?? 1} 步无吃子或翻子将判和`,
      };
  }
}

function renderRuleWarningBanner(state: GameState, warning: RuleWarning | null): string {
  if (!warning || state.winner || state.draw) return '';
  const { tag, text } = getRuleWarningCopy(state, warning);
  return `
    <div
      class="rule-warning-banner tone-${warning.tone} urgency-${warning.urgency}"
      role="status"
      aria-live="polite"
    >
      <span class="rule-warning-tag">${tag}</span>
      <span class="rule-warning-text">${text}</span>
    </div>
  `;
}

function renderPvpDrawBanner(): string {
  if (store.mode !== 'pvp' || !store.pvpDrawOfferBy || store.state.winner || store.state.draw) {
    return '';
  }
  const proposer = store.pvpDrawOfferBy;
  const responder = oppositeSide(proposer);
  return `
    <div class="online-banner tone-request" role="status" aria-live="polite">
      <span class="online-banner-text">${sideName(proposer)}提议和棋，请${sideName(responder)}确认</span>
      <div class="online-banner-actions">
        <button type="button" class="online-banner-btn accept" data-action="pvp-draw-accept">同意和棋</button>
        <button type="button" class="online-banner-btn reject" data-action="pvp-draw-reject">拒绝</button>
      </div>
    </div>
  `;
}

function renderShareModal(): string {
  const modal = store.shareModal;
  if (!modal) return '';
  const { record, includePlayers } = modal;
  const redLabel = escapeHtml(formatPlayerLabel(record.redPlayer, '红方', true));
  const blackLabel = escapeHtml(formatPlayerLabel(record.blackPlayer, '黑方', true));
  return `
    <div class="modal-backdrop" data-action="close-share-modal">
      <div class="modal-box confirm-modal share-modal" data-stop-prop="true" role="dialog" aria-modal="true" aria-labelledby="share-modal-title">
        <h2 id="share-modal-title">分享联机棋谱</h2>
        <p class="confirm-modal-desc">可选择是否在复盘链接中附带双方 B 站昵称与 UID（${redLabel} vs ${blackLabel}）。默认不包含以保护隐私。</p>
        <label class="share-privacy-option">
          <input
            type="checkbox"
            data-action="toggle-share-players"
            ${includePlayers ? 'checked' : ''}
          />
          <span>包含双方 B 站个人信息（昵称与 UID）</span>
        </label>
        <div class="modal-actions">
          <button type="button" class="icon-btn" data-action="close-share-modal">取消</button>
          <button type="button" class="icon-btn primary" data-action="confirm-share-replay">复制分享链接</button>
        </div>
      </div>
    </div>
  `;
}

function renderConfirmModal(): string {
  const dialog = store.confirmDialog;
  if (!dialog) return '';
  return `
    <div class="modal-backdrop" data-action="confirm-cancel">
      <div class="modal-box confirm-modal" data-stop-prop="true" role="dialog" aria-modal="true" aria-labelledby="confirm-modal-title">
        <h2 id="confirm-modal-title">${escapeHtml(dialog.title)}</h2>
        <p class="confirm-modal-desc">${escapeHtml(dialog.message)}</p>
        <div class="modal-actions">
          <button type="button" class="icon-btn" data-action="confirm-cancel">取消</button>
          <button type="button" class="icon-btn ${dialog.confirmTone}" data-action="confirm-accept">${escapeHtml(dialog.confirmLabel)}</button>
        </div>
      </div>
    </div>
  `;
}

function renderOnlineBanner(): string {
  if (store.mode !== 'online') return '';
  const o = store.online;

  if (o.pendingIncoming) {
    const label =
      o.pendingIncoming.kind === 'undo'
        ? '对方请求悔棋'
        : o.pendingIncoming.kind === 'draw'
          ? '对方请求和棋'
          : '对方邀请再来一局';
    return `
      <div class="online-banner tone-request" role="status" aria-live="polite">
        <span class="online-banner-text">${label}</span>
        <div class="online-banner-actions">
          <button type="button" class="online-banner-btn accept" data-action="online-accept-incoming">同意</button>
          <button type="button" class="online-banner-btn reject" data-action="online-reject-incoming">拒绝</button>
        </div>
      </div>
    `;
  }

  if (o.pendingOutgoing) {
    const label =
      o.pendingOutgoing === 'undo'
        ? '已发送悔棋请求，等待对方确认…'
        : o.pendingOutgoing === 'draw'
          ? '已发送和棋请求，等待对方确认…'
          : '已发送再来一局邀请，等待对方确认…';
    return `
      <div class="online-banner tone-info" role="status" aria-live="polite">
        <span class="online-banner-text">${label}</span>
      </div>
    `;
  }

  if (o.desynced) {
    return `
      <div class="online-banner tone-warn" role="status" aria-live="polite">
        <span class="online-banner-text">双方局面校验不一致，建议重新开局</span>
      </div>
    `;
  }

  if (o.status === 'reconnecting') {
    return `
      <div class="online-banner tone-reconnecting" role="status" aria-live="polite">
        <span class="online-banner-text">网络波动，正在尝试自动恢复连接…</span>
        <div class="online-banner-actions">
          <button type="button" class="online-banner-btn" data-action="online-reconnect">手动重连</button>
        </div>
      </div>
    `;
  }

  if (o.status === 'disconnected' || o.status === 'failed') {
    const text = o.peerLeft ? '对方已离开房间' : '好友连接已断开';
    const canResume = hasResumableOnlineMatch();
    return `
      <div class="online-banner tone-warn" role="status" aria-live="polite">
        <span class="online-banner-text">${text}</span>
        <div class="online-banner-actions">
          ${canResume
        ? `<button type="button" class="online-banner-btn accept" data-action="online-reconnect">续盘重连</button>`
        : `<button type="button" class="online-banner-btn" data-action="enter-online">重新联机</button>`
      }
        </div>
      </div>
    `;
  }

  return '';
}

function renderGameView(state: GameState): string {
  const isOver = Boolean(state.winner || state.draw);
  const threatenedPieces =
    store.captureHintEnabled && !isOver && isHumanTurn() && !store.aiThinking
      ? getThreatenedOwnPieces(state, state.turn)
      : [];
  const threatVisual = getActiveThreatVisual(state, threatenedPieces);
  const isCheck = !isOver && state.inCheck[state.turn];
  const result = isOver ? getResultPresentation(state) : null;
  const activeWarning = isOver ? null : store.ruleWarning;
  const onlineBannerHtml = renderOnlineBanner();
  const pvpDrawBannerHtml = renderPvpDrawBanner();
  const warningBannerHtml = renderRuleWarningBanner(state, activeWarning);
  const hasTopBanner = Boolean(onlineBannerHtml || pvpDrawBannerHtml || warningBannerHtml);

  const turnText = result
    ? `${result.headline} · 结算`
    : store.aiThinking
      ? 'AI 思考...'
      : store.mode === 'pve'
        ? state.turn === store.humanSide
          ? isCheck
            ? '你被将军'
            : '轮到你走'
          : isCheck
            ? 'AI 被将'
            : 'AI 回合'
        : store.mode === 'online'
          ? store.online.status === 'reconnecting'
            ? '网络波动…'
            : store.online.status !== 'connected'
              ? '连接已断开'
              : state.turn === store.humanSide
                ? isCheck
                  ? '你被将军'
                  : '轮到你走'
                : isCheck
                  ? '对方被将'
                  : '等待对方'
          : isCheck
            ? `${sideName(state.turn)}被将`
            : `${sideName(state.turn)}行棋`;
  const turnClass = result ? result.badgeClass : state.turn;

  return `
    <div class="app-shell game-shell ${activeWarning ? 'has-rule-warning' : ''} ${hasTopBanner ? 'has-top-banner' : ''}">
      <main class="board-stage">
        <header class="game-topbar">
          <button
            type="button"
            class="nav-icon-btn"
            data-action="go-home"
            aria-label="返回首页"
            title="返回首页"
          >${renderBackIconSvg()}</button>

          <div class="topbar-center">
            <span
              class="turn-badge ${turnClass} ${isCheck ? 'in-check' : ''} ${isOver ? 'clickable' : ''}"
              ${isOver ? 'data-action="open-victory" role="button" tabindex="0" title="查看结算"' : ''}
            >${turnText}</span>
            ${getGameVariant(state) === 'faction'
      ? '<span class="variant-pill" title="阵营分洗：己方半场只翻己子，不可吃己方暗子，动态九宫不变">阵营分洗</span>'
      : ''
    }
          </div>

          <div class="topbar-right">
            <div class="menu-anchor">
              <button
                type="button"
                class="nav-icon-btn ${store.showMenu ? 'open' : ''}"
                data-action="toggle-menu"
                aria-label="对局菜单"
                aria-expanded="${store.showMenu ? 'true' : 'false'}"
                aria-haspopup="menu"
                title="对局菜单"
              >${renderMenuIconSvg(store.showMenu)}</button>
              ${renderActionMenu(state)}
            </div>
          </div>
        </header>

        ${onlineBannerHtml}
        ${pvpDrawBannerHtml}
        ${warningBannerHtml}

        ${renderCaptureStrip('top', state)}

        <div class="board-frame ${activeMoveAnim && !activeMoveAnim.impactTriggered ? 'is-move-animating' : ''}">
          <div class="board-inner">
            ${buildBoardSvg(state)}
            <div class="board-hit-layer">
              ${renderBoardCells(state, threatVisual, threatenedPieces)}
            </div>
            ${buildLastMoveOverlaySvg(state)}
            ${buildThreatOverlaySvg(threatVisual)}
          </div>
          <div class="board-move-anim-layer" aria-hidden="true"></div>
        </div>

        ${renderCaptureStrip('bottom', state)}
      </main>
    </div>
  `;
}

function render(): void {
  const app = document.getElementById('app');
  if (!app) return;

  const { state } = store;
  const toastHtml = store.toastMessage
    ? `<div class="home-toast" role="status" aria-live="polite">${store.toastMessage}</div>`
    : '';

  if (store.view === 'replay' && store.replay) {
    app.innerHTML = `
      ${renderReplayView(store.replay)}
      ${renderShareModal()}
      ${renderConfirmModal()}
      ${toastHtml}
    `;
    store.animateLastMove = false;
    return;
  }

  if (store.view === 'home') {
    app.innerHTML = `
      ${renderHomeView()}
      ${renderOnlineModal()}
      ${renderRulesModal()}
      ${renderUpdateNoticeModal()}
      ${renderRecordsModal()}
      ${renderShareModal()}
      ${renderConfirmModal()}
      ${toastHtml}
    `;
    store.animateLastMove = false;
    return;
  }

  app.innerHTML = `
    ${renderGameView(state)}
    ${renderOnlineModal()}
    ${renderRulesModal()}
    ${renderUpdateNoticeModal()}
    ${renderRecordsModal()}
    ${renderVictoryModal(state)}
    ${renderShareModal()}
    ${renderConfirmModal()}
    ${toastHtml}
  `;

  // 动画仅在落子当次渲染触发，避免后续点击选子重复播放
  store.animateLastMove = false;
  syncActiveMoveAnimationDom();
}

// 同步联机输入框内容，不触发全量重绘以免丢失焦点
document.addEventListener('input', (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target) return;
  if (target.tagName === 'TEXTAREA') {
    const ta = target as HTMLTextAreaElement;
    if (ta.dataset.onlineInput === 'true') {
      store.online.inputCode = ta.value;
      store.online.errorMessage = null;
    }
  } else if (target.tagName === 'INPUT') {
    const input = target as HTMLInputElement;
    if (input.dataset.onlineRoomInput === 'true') {
      store.online.roomInput = input.value;
      store.online.errorMessage = null;
    }
  }
});

// 统一事件委托，避免重绘时反复绑定监听器
document.addEventListener('click', (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target) return;

  // 处理棋盘点击
  if (store.view === 'game') {
    const cell = target.closest<HTMLElement>('.cell-hit');
    if (cell) {
      const row = Number(cell.dataset.row);
      const col = Number(cell.dataset.col);
      if (!Number.isNaN(row) && !Number.isNaN(col)) {
        handleCellClick(row, col);
      }
      return;
    }
  }

  if (target.closest('a[href]')) return;

  const actionEl = target.closest<HTMLElement>('[data-action]');
  if (!actionEl) return;

  // 点击难度行留白不触发整张模式卡跳转
  if (actionEl.classList.contains('mode-card') && target.closest('[data-stop-card="true"]')) {
    return;
  }

  // 点击弹窗内部不关闭遮罩
  const action = actionEl.dataset.action;
  if (
    (action === 'close-rules' ||
      action === 'close-update-notice' ||
      action === 'close-victory' ||
      action === 'confirm-cancel' ||
      action === 'close-share-modal' ||
      action === 'close-records') &&
    target.closest('[data-stop-prop="true"]') &&
    actionEl.classList.contains('modal-backdrop')
  ) {
    return;
  }

  switch (action) {
    case 'enter-pve':
      startMode('pve');
      break;
    case 'enter-pvp':
      startMode('pvp');
      break;
    case 'resume-game':
      resumeGame();
      break;
    case 'enter-online':
      store.showMenu = false;
      store.showVictoryModal = false;
      store.online.modalIntent = 'new';
      if (
        store.online.status === 'idle' ||
        store.online.status === 'disconnected' ||
        store.online.status === 'failed'
      ) {
        store.online.hostVariantChoice = store.variant;
      }
      store.showOnlineModal = true;
      render();
      maybeStartBrokerProbe();
      break;
    case 'online-reconnect':
      store.showMenu = false;
      store.showVictoryModal = false;
      store.online.modalIntent = hasResumableOnlineMatch() ? 'resume' : 'new';
      store.online.errorMessage = null;
      if (store.online.status !== 'connected' && (onlineSession || roomSignaling)) {
        clearOnlineHandshake(false);
      }
      store.showOnlineModal = true;
      render();
      maybeStartBrokerProbe();
      break;
    case 'online-switch-new':
      store.online.modalIntent = 'new';
      clearOnlineHandshake(true);
      render();
      maybeStartBrokerProbe();
      break;
    case 'close-online':
      store.showOnlineModal = false;
      stopBrokerProbe();
      render();
      break;
    case 'online-method-room':
      if (store.online.method !== 'room') {
        if (store.online.status !== 'connected' && (onlineSession || roomSignaling)) {
          clearOnlineHandshake(false);
        }
        store.online.method = 'room';
        store.online.errorMessage = null;
        render();
        maybeStartBrokerProbe();
      }
      break;
    case 'online-method-manual':
      if (store.online.method !== 'manual') {
        if (store.online.status !== 'connected' && (onlineSession || roomSignaling)) {
          clearOnlineHandshake(false);
        }
        stopBrokerProbe();
        store.online.method = 'manual';
        store.online.errorMessage = null;
        render();
      }
      break;
    case 'online-recheck-brokers':
      startBrokerProbe(true);
      break;
    case 'online-tab-host':
      if (store.online.tab !== 'host') {
        if (store.online.status !== 'connected' && (onlineSession || roomSignaling)) {
          clearOnlineHandshake(false);
        }
        store.online.tab = 'host';
        store.online.errorMessage = null;
        render();
        maybeStartBrokerProbe();
      }
      break;
    case 'online-tab-guest':
      if (store.online.tab !== 'guest') {
        if (store.online.status !== 'connected' && (onlineSession || roomSignaling)) {
          clearOnlineHandshake(false);
        }
        store.online.tab = 'guest';
        store.online.errorMessage = null;
        render();
        maybeStartBrokerProbe();
      }
      break;
    case 'online-host-side-red':
      store.online.hostSideChoice = 'red';
      render();
      break;
    case 'online-host-side-black':
      store.online.hostSideChoice = 'black';
      render();
      break;
    case 'online-host-variant-mixed':
      store.online.hostVariantChoice = 'mixed';
      render();
      break;
    case 'online-host-variant-faction':
      store.online.hostVariantChoice = 'faction';
      render();
      break;
    case 'online-create-room':
      handleCreateHostRoom();
      break;
    case 'online-join-room':
      handleJoinRoomByCode();
      break;
    case 'online-copy-room':
      if (store.online.roomCode) {
        void copyTextToClipboard(store.online.roomCode).then((ok) => {
          showToast(ok ? `房间号 ${store.online.roomCode} 已复制` : '自动复制失败，请手动抄录房间号');
        });
      }
      break;
    case 'online-copy-invite-link':
      if (store.online.roomCode) {
        const url = buildInviteUrl(store.online.roomCode);
        if (url) {
          const inviteVariantLabel =
            store.online.hostVariantChoice === 'faction' ? ' · 阵营分洗' : '';
          const inviteText = `来下「动态九宫揭棋${inviteVariantLabel}」！房间号：${store.online.roomCode}\n点击直接加入：${url}`;
          void copyTextToClipboard(inviteText).then((ok) => {
            showToast(ok ? '邀请链接已复制，快发给好友吧' : '自动复制失败，请手动复制房间号');
          });
        }
      }
      break;
    case 'online-create-offer':
      void handleCreateHostOffer();
      break;
    case 'online-accept-answer':
      void handleAcceptGuestAnswer();
      break;
    case 'online-join-offer':
      void handleJoinWithHostOffer();
      break;
    case 'online-copy-code':
      if (store.online.generatedCode) {
        void copyTextToClipboard(store.online.generatedCode).then((ok) => {
          showToast(ok ? '口令已复制到剪贴板' : '自动复制失败，请长按口令框全选复制');
        });
      }
      break;
    case 'online-reset-modal':
      if (hasResumableOnlineMatch()) {
        clearOnlineHandshake(true);
        store.online.modalIntent = 'resume';
      } else {
        resetOnlineSession(true, true);
      }
      render();
      maybeStartBrokerProbe();
      break;
    case 'offer-draw':
      handleOfferDraw();
      break;
    case 'request-resign':
      handleRequestResign();
      break;
    case 'confirm-accept':
      handleConfirmDialogAccept();
      break;
    case 'confirm-cancel':
      store.confirmDialog = null;
      render();
      break;
    case 'pvp-draw-accept':
      handlePvpDrawRespond(true);
      break;
    case 'pvp-draw-reject':
      handlePvpDrawRespond(false);
      break;
    case 'online-rematch':
      handleOnlineRematchRequest();
      break;
    case 'online-accept-incoming':
      handleRespondIncoming(true);
      break;
    case 'online-reject-incoming':
      handleRespondIncoming(false);
      break;
    case 'online-disconnect':
      resetOnlineSession(true, true);
      store.showMenu = false;
      goHome();
      showToast('已断开联机');
      break;
    case 'go-home':
      goHome();
      break;
    case 'toggle-menu':
      store.showMenu = !store.showMenu;
      render();
      break;
    case 'close-menu':
      store.showMenu = false;
      render();
      break;
    case 'open-victory':
      if (store.state.winner || store.state.draw) {
        clearVictoryModalTimer();
        store.showMenu = false;
        store.showVictoryModal = true;
        render();
      }
      break;
    case 'variant-mixed':
      if (store.variant !== 'mixed') {
        store.variant = 'mixed';
        saveGameVariant('mixed');
        render();
      }
      break;
    case 'variant-faction':
      if (store.variant !== 'faction') {
        store.variant = 'faction';
        saveGameVariant('faction');
        render();
      }
      break;
    case 'menu-variant-mixed':
      store.showMenu = false;
      if (store.variant !== 'mixed' || getGameVariant(store.state) !== 'mixed') {
        store.variant = 'mixed';
        saveGameVariant('mixed');
        resetGame();
      } else {
        render();
      }
      break;
    case 'menu-variant-faction':
      store.showMenu = false;
      if (store.variant !== 'faction' || getGameVariant(store.state) !== 'faction') {
        store.variant = 'faction';
        saveGameVariant('faction');
        resetGame();
      } else {
        render();
      }
      break;
    case 'mode-pve':
      store.showMenu = false;
      if (store.mode !== 'pve') {
        store.mode = 'pve';
        store.humanSide = store.pveSide;
        store.flippedView = store.humanSide === 'black';
        resetGame();
      } else {
        render();
      }
      break;
    case 'mode-pvp':
      store.showMenu = false;
      if (store.mode !== 'pvp') {
        store.mode = 'pvp';
        store.flippedView = false;
        resetGame();
      } else {
        render();
      }
      break;
    case 'home-side-red':
      store.pveSide = 'red';
      render();
      break;
    case 'home-side-black':
      store.pveSide = 'black';
      render();
      break;
    case 'side-red':
      store.showMenu = false;
      if (store.humanSide !== 'red' || store.pveSide !== 'red') {
        store.pveSide = 'red';
        store.humanSide = 'red';
        store.flippedView = false;
        resetGame();
      } else {
        render();
      }
      break;
    case 'side-black':
      store.showMenu = false;
      if (store.humanSide !== 'black' || store.pveSide !== 'black') {
        store.pveSide = 'black';
        store.humanSide = 'black';
        store.flippedView = true;
        resetGame();
      } else {
        render();
      }
      break;
    case 'diff-easy':
      store.difficulty = 'easy';
      render();
      break;
    case 'diff-medium':
      store.difficulty = 'medium';
      render();
      break;
    case 'diff-hard':
      store.difficulty = 'hard';
      render();
      break;
    case 'diff-master':
      store.difficulty = 'master';
      render();
      break;
    case 'toggle-capture-hint':
      store.captureHintEnabled = !store.captureHintEnabled;
      saveCaptureHintEnabled(store.captureHintEnabled);
      refreshSelectionTargetRisks();
      render();
      break;
    case 'toggle-sound':
      sound.enabled = !sound.enabled;
      render();
      break;
    case 'open-rules':
      store.showMenu = false;
      store.showRulesModal = true;
      render();
      break;
    case 'close-rules':
      store.showRulesModal = false;
      render();
      break;
    case 'open-update-notice':
      store.showMenu = false;
      store.showUpdateNoticeModal = true;
      markUpdateNoticeSeen();
      void gameRecordRepo.markUpdateNoticeSeenInCloud(CURRENT_UPDATE_NOTICE.version);
      render();
      break;
    case 'close-update-notice':
      store.showUpdateNoticeModal = false;
      markUpdateNoticeSeen();
      void gameRecordRepo.markUpdateNoticeSeenInCloud(CURRENT_UPDATE_NOTICE.version);
      render();
      break;
    case 'close-victory':
      store.showVictoryModal = false;
      render();
      break;
    case 'undo':
      store.showMenu = false;
      handleUndo();
      break;
    case 'flip-view':
      store.showMenu = false;
      store.flippedView = !store.flippedView;
      render();
      break;
    case 'restart':
      resetGame();
      break;
    case 'open-records':
      openRecordsModal();
      break;
    case 'close-records':
      store.records.showModal = false;
      if (!store.records.batchExporting) {
        store.records.batchMode = false;
        store.records.selectedIds = [];
      }
      render();
      break;
    case 'toggle-batch-export':
      handleToggleBatchMode();
      break;
    case 'toggle-select-record': {
      const recordId = actionEl.dataset.recordId;
      if (recordId) {
        handleToggleSelectRecord(recordId);
      }
      break;
    }
    case 'batch-select-all':
      handleSelectAllFilteredRecords();
      break;
    case 'batch-select-invert':
      handleInvertFilteredRecords();
      break;
    case 'batch-select-clear':
      handleClearSelectedRecords();
      break;
    case 'toggle-batch-export-players':
      if (!store.records.batchExporting) {
        store.records.includePlayersInExport = !store.records.includePlayersInExport;
        render();
      }
      break;
    case 'batch-export-download':
      handleBatchExportRecords('download');
      break;
    case 'batch-export-copy':
      handleBatchExportRecords('copy');
      break;
    case 'refresh-records':
      void gameRecordRepo.refreshFromCloud().then(() => {
        const snap = gameRecordRepo.getStatusSnapshot();
        showToast(snap.message);
      });
      break;
    case 'records-filter-all':
      store.records.filter = 'all';
      render();
      break;
    case 'records-filter-favorite':
      store.records.filter = 'favorite';
      render();
      break;
    case 'records-filter-pve':
      store.records.filter = 'pve';
      render();
      break;
    case 'records-filter-pvp':
      store.records.filter = 'pvp';
      render();
      break;
    case 'records-filter-online':
      store.records.filter = 'online';
      render();
      break;
    case 'replay-record': {
      const recordId = actionEl.dataset.recordId;
      if (recordId) {
        handleOpenRecordReplay(recordId);
      }
      break;
    }
    case 'delete-record': {
      const recordId = actionEl.dataset.recordId;
      if (recordId) {
        handleRequestDeleteRecord(recordId);
      }
      break;
    }
    case 'toggle-favorite-record': {
      const recordId = actionEl.dataset.recordId;
      if (recordId) {
        handleToggleFavoriteRecord(recordId);
      }
      break;
    }
    case 'replay-current':
      handleReplayCurrentGame();
      break;
    case 'share-current-replay':
      handleShareCurrentGame();
      break;
    case 'replay-share':
      if (store.replay) {
        handleShareReplayRecord(store.replay.record);
      }
      break;
    case 'toggle-share-players':
      if (store.shareModal) {
        store.shareModal.includePlayers = !store.shareModal.includePlayers;
        render();
      }
      break;
    case 'close-share-modal':
      store.shareModal = null;
      render();
      break;
    case 'confirm-share-replay':
      if (store.shareModal) {
        const { record, includePlayers } = store.shareModal;
        store.shareModal = null;
        render();
        executeShareReplayRecord(record, includePlayers);
      }
      break;
    case 'replay-exit':
      exitReplayView();
      break;
    case 'replay-first':
      setReplayPly(0, true);
      break;
    case 'replay-prev':
      if (store.replay) {
        setReplayPly(store.replay.ply - 1, true);
      }
      break;
    case 'replay-next':
      if (store.replay) {
        setReplayPly(store.replay.ply + 1, true);
      }
      break;
    case 'replay-last':
      if (store.replay) {
        setReplayPly(store.replay.timeline.length - 1, true);
      }
      break;
    case 'replay-toggle-play':
      toggleReplayAutoPlay();
      break;
    case 'replay-toggle-xray':
      if (store.replay) {
        store.replay.revealDark = !store.replay.revealDark;
        render();
      }
      break;
    case 'replay-flip':
      if (store.replay) {
        store.replay.flippedView = !store.replay.flippedView;
        render();
      }
      break;
  }
});

// 键盘辅助：Escape 关闭浮层或取消选子，Ctrl/Cmd+Z 悔棋，回车/空格触发首页卡片或终局徽章
document.addEventListener('keydown', (ev) => {
  const target = ev.target as HTMLElement | null;
  const isEditingField = Boolean(
    target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  );

  if (ev.key === 'Escape') {
    if (store.confirmDialog) {
      store.confirmDialog = null;
      render();
    } else if (store.view === 'replay' && store.replay) {
      exitReplayView();
    } else if (store.records.showModal) {
      store.records.showModal = false;
      render();
    } else if (store.showOnlineModal) {
      store.showOnlineModal = false;
      stopBrokerProbe();
      render();
    } else if (store.showRulesModal) {
      store.showRulesModal = false;
      render();
    } else if (store.showUpdateNoticeModal) {
      store.showUpdateNoticeModal = false;
      markUpdateNoticeSeen();
      void gameRecordRepo.markUpdateNoticeSeenInCloud(CURRENT_UPDATE_NOTICE.version);
      render();
    } else if (store.showVictoryModal) {
      store.showVictoryModal = false;
      render();
    } else if (store.showMenu) {
      store.showMenu = false;
      render();
    } else if (store.view === 'game' && store.selected) {
      clearSelection();
      render();
    }
    return;
  }

  if (
    ev.key === 'Enter' &&
    target &&
    target.tagName === 'INPUT' &&
    (target as HTMLInputElement).dataset.onlineRoomInput === 'true'
  ) {
    ev.preventDefault();
    handleJoinRoomByCode();
    return;
  }

  if (isEditingField) return;

  if (store.view === 'replay' && store.replay && !store.confirmDialog) {
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      setReplayPly(store.replay.ply - 1, true);
      return;
    }
    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      setReplayPly(store.replay.ply + 1, true);
      return;
    }
    if (ev.key === 'Home') {
      ev.preventDefault();
      setReplayPly(0, true);
      return;
    }
    if (ev.key === 'End') {
      ev.preventDefault();
      setReplayPly(store.replay.timeline.length - 1, true);
      return;
    }
    if (ev.key === ' ' && (!target || target.tagName !== 'BUTTON')) {
      ev.preventDefault();
      toggleReplayAutoPlay();
      return;
    }
  }

  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
    if (
      store.view === 'game' &&
      !store.confirmDialog &&
      !store.records.showModal &&
      !store.showOnlineModal &&
      !store.showRulesModal &&
      !store.showUpdateNoticeModal &&
      !store.showVictoryModal &&
      canUndo()
    ) {
      ev.preventDefault();
      handleUndo();
    }
    return;
  }

  if (ev.key !== 'Enter' && ev.key !== ' ') return;
  if (!target || target.tagName === 'BUTTON') return;
  const card = target.closest<HTMLElement>(
    '.mode-card[data-action], .resume-card[data-action], .records-entry-card[data-action], .record-item-main[data-action], .turn-badge[data-action]'
  );
  if (card) {
    ev.preventDefault();
    card.click();
  }
});

window.addEventListener('beforeunload', () => {
  stopReplayAutoPlay();
  stopBrokerProbe();
  closeRoomSignaling();
  if (onlineSession) {
    onlineSession.close(true);
    onlineSession = null;
  }
});

let startupBlockedUpdateNotice = false;
let hasWindowLoaded = typeof document !== 'undefined' && document.readyState === 'complete';

function maybeAutoShowUpdateNotice(shouldRender: boolean): boolean {
  if (startupBlockedUpdateNotice) return false;
  if (
    store.view !== 'home' ||
    store.showOnlineModal ||
    store.showRulesModal ||
    store.showUpdateNoticeModal ||
    store.records.showModal ||
    store.confirmDialog ||
    store.shareModal
  ) {
    return false;
  }

  const snap = gameRecordRepo.getStatusSnapshot();
  const decision = resolveAutoShowUpdateNoticeDecision({
    version: CURRENT_UPDATE_NOTICE.version,
    env: snap.env,
    cloudLoaded: gameRecordRepo.hasLoadedUpdateNoticeFromCloud(),
    cloudSeenVersion: gameRecordRepo.getSeenUpdateNoticeVersion(),
    cloudStatus: snap.status,
    afterWindowLoad: hasWindowLoaded,
  });
  if (decision !== 'show') return false;

  store.showUpdateNoticeModal = true;
  markUpdateNoticeSeen(CURRENT_UPDATE_NOTICE.version);
  void gameRecordRepo.markUpdateNoticeSeenInCloud(CURRENT_UPDATE_NOTICE.version);
  if (shouldRender) {
    render();
  }
  return true;
}

gameRecordRepo.subscribe(() => {
  maybeAutoShowUpdateNotice(false);
  if (store.view === 'home' || store.records.showModal || store.showVictoryModal) {
    render();
  }
});

const toySafeArea = initToySafeArea();
void toySafeArea.sync();
if (typeof window !== 'undefined') {
  window.addEventListener(
    'beforeunload',
    () => {
      toySafeArea.destroy();
    },
    { once: true }
  );
}

render();
void gameRecordRepo.loadIndex().finally(() => {
  maybeAutoShowUpdateNotice(true);
});
void refreshLocalPlayerInfo();
window.addEventListener(
  'load',
  () => {
    hasWindowLoaded = true;
    void toySafeArea.sync();
    void gameRecordRepo.loadIndex().finally(() => {
      maybeAutoShowUpdateNotice(true);
    });
    void refreshLocalPlayerInfo();
  },
  { once: true }
);

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    void tryOpenReplayFromLocation(true);
  });

  const openedReplayFromUrl = tryOpenReplayFromLocation(true);
  let joinedRoomFromUrl = false;

  if (!openedReplayFromUrl && window.location.search) {
    try {
      const params = new URLSearchParams(window.location.search);
      const rawRoom = params.get('room');
      const parsedRoom = rawRoom ? extractRoomCode(rawRoom) : null;
      if (parsedRoom) {
        joinedRoomFromUrl = true;
        params.delete('room');
        const nextSearch = params.toString();
        const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
        try {
          window.history.replaceState(null, '', nextUrl);
        } catch {
          // 忽略沙箱环境下 replaceState 限制
        }
        store.online.method = 'room';
        store.online.tab = 'guest';
        store.online.modalIntent = 'new';
        store.online.roomInput = parsedRoom;
        store.showOnlineModal = true;
        handleJoinRoomByCode();
      }
    } catch {
      // ignore URL parse error
    }
  }

  if (openedReplayFromUrl || joinedRoomFromUrl) {
    startupBlockedUpdateNotice = true;
  } else {
    maybeAutoShowUpdateNotice(true);
  }
}
