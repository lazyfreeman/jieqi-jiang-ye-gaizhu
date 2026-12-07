export type Side = 'red' | 'black';

/**
 * 玩法变体：
 * - 'mixed'（全盘混洗）：32 子全盘混洗（含老将），暗子可能翻出敌子，可吃任意暗子（含己方暗子）。
 * - 'faction'（阵营分洗）：红黑各自洗自己的 16 子（含老将），己方半场只翻己子，不可吃己方暗子，动态九宫规则不变。
 */
export type GameVariant = 'mixed' | 'faction';

export type PieceType =
  | 'king'
  | 'advisor'
  | 'elephant'
  | 'horse'
  | 'chariot'
  | 'cannon'
  | 'soldier';

export interface Coord {
  row: number;
  col: number;
}

export interface Palace {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
  origin: Coord;
}

export interface Piece {
  id: number;
  /** 真实阵营（翻开后可见） */
  owner: Side;
  /** 真实兵种（翻开后可见） */
  type: PieceType;
  /** 初始暗子所在半场（未翻开时决定归谁操控；双方均可吃掉任意暗子） */
  slotSide: Side;
  /** 初始位置对应的传统象棋兵种（未翻开时按该兵种走法移动一步） */
  slotType: PieceType;
  revealed: boolean;
  row: number;
  col: number;
}

export type GameEventKind =
  | 'flip_ally'
  | 'flip_betrayal'
  | 'palace_spawn_ally'
  | 'palace_spawn_enemy'
  | 'capture_dark_reveal'
  | 'check'
  | 'win_checkmate'
  | 'win_exposed_king'
  | 'win_capture_king'
  | 'win_blind_king'
  | 'win_flying_general'
  | 'lose_self_king'
  | 'win_no_moves'
  | 'lose_perpetual_check'
  | 'draw_perpetual_check'
  | 'draw_perpetual_chase'
  | 'draw_repetition'
  | 'draw_natural_limit'
  | 'win_resign'
  | 'draw_agreed';

export interface GameEvent {
  kind: GameEventKind;
  title: string;
  detail: string;
  tone: 'info' | 'gold' | 'danger' | 'chaos';
}

export interface CapturedSummary {
  id: number;
  owner: Side;
  type: PieceType;
  wasDark: boolean;
  /** 被吃棋子原本所在的公开半场（暗子被吃时用于联机端区分显示） */
  slotSide?: Side;
}

export interface MoveRecord {
  moveNumber: number;
  from: Coord;
  to: Coord;
  moverSide: Side;
  pieceId: number;
  wasDark: boolean;
  slotType: PieceType;
  revealedOwner: Side;
  revealedType: PieceType;
  betrayal: boolean;
  spawnedPalaceFor: Side | null;
  captured: CapturedSummary | null;
  flyingGeneral: boolean;
  /** 本步走完后是否将军对方（用于长将判定） */
  gaveCheck: boolean;
  /** 本步走完后，走子方刚走动的棋子能合法吃到的敌方棋子 id（用于长捉判定，不含明将） */
  chaseTargets: number[];
  /** 本步走完后，刚走动的己方明子对敌方明子构成的真捉目标 id（用于一将一捉判定，绝不读取暗子身份） */
  trueChaseTargets?: number[];
  notation: string;
}

export interface GameState {
  board: (Piece | null)[][];
  turn: Side;
  /** 玩法变体（缺省视为 'mixed' 以保持历史状态与单测兼容） */
  variant?: GameVariant;
  palaces: Record<Side, Palace | null>;
  winner: Side | null;
  winReason: string | null;
  /** 和棋标记（长捉/重复局面/自然限着） */
  draw: boolean;
  drawReason: string | null;
  captured: Record<Side, Piece[]>;
  history: MoveRecord[];
  lastMove: MoveRecord | null;
  lastEvents: GameEvent[];
  inCheck: Record<Side, boolean>;
  moveCount: number;
  /** 每步走完后的局面键，positionKeys[0] 为开局局面 */
  positionKeys: string[];
  /** 最近一次吃子或翻子的步数，用于自然限着 */
  lastProgressPly: number;
}

export type RepetitionRuleKind =
  | 'lose_perpetual_check'
  | 'draw_perpetual_check'
  | 'draw_perpetual_chase'
  | 'draw_repetition';

export type RuleWarningKind = RepetitionRuleKind | 'draw_natural_limit';

export interface RepetitionTriggerMove {
  from: Coord;
  to: Coord;
  kind: RepetitionRuleKind;
  winner: Side | null;
  reason: string;
  chaseActor?: string;
  perpetualLabel?: '长将' | '一将一捉';
}

export interface RuleWarning {
  kind: RuleWarningKind;
  /** 'imminent' 表示下一步就可能立刻触发；'upcoming' 表示提前多步预警（如局面已重复 2/3 或临近自然限着） */
  urgency: 'upcoming' | 'imminent';
  /** 长将判负为 danger，各类判和预警为 warning */
  tone: 'warning' | 'danger';
  /** 仅 lose_perpetual_check 非 null：触发后将被判负的一方 */
  losingSide: Side | null;
  /** 重复局面预警时当前已重复次数（通常为 2） */
  repetitionCount?: number;
  /** 长捉预警时的长捉方描述（如 '红方长捉' / '黑方长捉' / '双方长捉'） */
  chaseActor?: string;
  /** 长将 / 一将一捉判负预警的具体违规类型标签 */
  perpetualLabel?: '长将' | '一将一捉';
  /** 自然限着预警时距离判和还剩多少步（ply） */
  remainingPlies?: number;
  /** 当前轮走方所有走完就会立刻触发重复局面裁决的合法走法（用于棋盘落点标记） */
  triggerMoves: RepetitionTriggerMove[];
}

export type GameMode = 'pve' | 'pvp' | 'online';
export type AiDifficulty = 'easy' | 'medium' | 'hard' | 'master';
