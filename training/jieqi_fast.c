/*
 * 动态九宫揭棋 · 高速 C11 + OpenMP 自对弈与 NNUE v2 特征提取引擎
 *
 * 编译命令（Linux / Google Colab）:
 *   gcc -O3 -march=native -ffast-math -fopenmp -shared -fPIC jieqi_fast.c -o libjieqi_fast.so -lm
 *
 * 与前端 TypeScript 引擎 (src/engine/rules.ts, src/engine/ai.ts, src/engine/nnue.ts)
 * 严格保持规则与 v1(2634) / v2(3530) 稀疏 + 20 稠密 NNUE 特征完全位对齐！
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdio.h>

#ifdef _OPENMP
#include <omp.h>
#endif

#define BOARD_SIZE 90
#define EMPTY 0
#define PT_KING 1
#define PT_ADVISOR 2
#define PT_ELEPHANT 3
#define PT_HORSE 4
#define PT_CHARIOT 5
#define PT_CANNON 6
#define PT_SOLDIER 7

#define SIDE_RED 0
#define SIDE_BLACK 1

#define MAX_PLY 24
#define MAX_MOVES 128
#define INF 32000
#define MATE_SCORE 28000
#define MATE_THRESHOLD 25000

#define NNUE_V1_VERSION 1
#define NNUE_V2_VERSION 2
#define NNUE_V1_SPARSE_DIM 2634
#define NNUE_V2_SPARSE_DIM 3530
#define NNUE_DENSE_DIM 20
#define NNUE_OWN_PALACE_OFFSET 2520
#define NNUE_ENEMY_PALACE_OFFSET 2577
#define NNUE_REL_OWN_KING_OFFSET 2634
#define NNUE_REL_ENEMY_KING_OFFSET 3082
#define NNUE_REL_KING_SLOTS 28
#define MAX_ACTIVE_SPARSE 96

#define MAX_H1 256
#define MAX_H2 64

#define TT_SIZE 65536
#define TT_MASK (TT_SIZE - 1)
#define TT_EMPTY 0
#define TT_EXACT 1
#define TT_LOWER 2
#define TT_UPPER 3

static const int PIECE_VAL[8] = {0, 12000, 255, 270, 445, 940, 490, 145};
static const int DARK_SLOT_VAL[8] = {0, 18, 20, 22, 30, 46, 38, 16};
static const int MVV_VAL[8] = {0, 10000, 260, 275, 450, 950, 500, 150};
static const float MAX_COUNTS[7] = {1.0f, 2.0f, 2.0f, 2.0f, 2.0f, 2.0f, 5.0f};

static const int ORTHO_DR[4] = {-1, 1, 0, 0};
static const int ORTHO_DC[4] = {0, 0, -1, 1};
static const int DIAG_DR[4] = {-1, -1, 1, 1};
static const int DIAG_DC[4] = {-1, 1, -1, 1};

static const int HORSE_ATK_DR[8] = {-2, -2, 2, 2, -1, 1, -1, 1};
static const int HORSE_ATK_DC[8] = {-1, 1, -1, 1, -2, -2, 2, 2};
static const int HORSE_ATK_LEG_DR[8] = {-1, -1, 1, 1, -1, 1, -1, 1};
static const int HORSE_ATK_LEG_DC[8] = {-1, 1, -1, 1, -1, -1, 1, 1};

static const int HORSE_MOVE_DR[8] = {-2, -2, 2, 2, -1, 1, -1, 1};
static const int HORSE_MOVE_DC[8] = {-1, 1, -1, 1, -2, -2, 2, 2};
static const int HORSE_MOVE_LEG_DR[8] = {-1, -1, 1, 1, 0, 0, 0, 0};
static const int HORSE_MOVE_LEG_DC[8] = {0, 0, 0, 0, -1, -1, 1, 1};

static const int16_t PST_CHARIOT[90] = {
  18, 26, 22, 28, 32, 28, 22, 26, 18,
  24, 34, 30, 38, 42, 38, 30, 34, 24,
  20, 30, 28, 34, 38, 34, 28, 30, 20,
  16, 26, 24, 30, 34, 30, 24, 26, 16,
  14, 24, 22, 28, 32, 28, 22, 24, 14,
  12, 20, 18, 24, 26, 24, 18, 20, 12,
   8, 16, 14, 20, 22, 20, 14, 16,  8,
   6, 14, 12, 16, 18, 16, 12, 14,  6,
   4, 10, 10, 14, 16, 14, 10, 10,  4,
  -6,  6,  8, 12, 14, 12,  8,  6, -6
};

static const int16_t PST_HORSE[90] = {
  -18,  4, 10, 14, 12, 14, 10,  4, -18,
   -8, 14, 24, 28, 26, 28, 24, 14,  -8,
   -4, 18, 30, 36, 38, 36, 30, 18,  -4,
   -2, 16, 28, 34, 36, 34, 28, 16,  -2,
   -4, 14, 24, 30, 32, 30, 24, 14,  -4,
   -6, 12, 20, 24, 26, 24, 20, 12,  -6,
   -8,  8, 16, 20, 22, 20, 16,  8,  -8,
  -10,  6, 12, 14, 16, 14, 12,  6, -10,
  -14,  0,  6,  8, 10,  8,  6,  0, -14,
  -22, -8, -2,  2,  0,  2, -2, -8, -22
};

static const int16_t PST_CANNON[90] = {
   8, 12, 16, 18, 22, 18, 16, 12,  8,
  10, 14, 18, 22, 26, 22, 18, 14, 10,
  10, 16, 20, 24, 30, 24, 20, 16, 10,
   8, 14, 18, 22, 28, 22, 18, 14,  8,
   6, 12, 16, 20, 26, 20, 16, 12,  6,
   4, 10, 14, 18, 22, 18, 14, 10,  4,
   2,  8, 12, 16, 20, 16, 12,  8,  2,
   2,  8, 10, 14, 18, 14, 10,  8,  2,
   0,  4,  6, 10, 12, 10,  6,  4,  0,
  -4,  2,  4,  8, 10,  8,  4,  2, -4
};

static const int16_t PST_ADVISOR[90] = {
  -10,  0,  2,  4,  4,  4,  2,  0, -10,
    0, 12, 16, 18, 18, 18, 16, 12,   0,
    2, 16, 22, 26, 26, 26, 22, 16,   2,
    4, 18, 24, 28, 30, 28, 24, 18,   4,
    4, 18, 24, 28, 30, 28, 24, 18,   4,
    4, 16, 22, 26, 28, 26, 22, 16,   4,
    2, 14, 20, 24, 24, 24, 20, 14,   2,
    0, 10, 16, 18, 18, 18, 16, 10,   0,
   -2,  6, 10, 12, 14, 12, 10,  6,  -2,
  -12, -2,  2,  4,  4,  4,  2, -2, -12
};

static const int16_t PST_ELEPHANT[90] = {
  -8, -4,  2,  4,  6,  4,  2, -4, -8,
  -4,  4, 10, 12, 14, 12, 10,  4, -4,
   2, 10, 18, 20, 22, 20, 18, 10,  2,
   4, 12, 20, 24, 26, 24, 20, 12,  4,
   6, 14, 22, 26, 28, 26, 22, 14,  6,
   6, 14, 22, 26, 28, 26, 22, 14,  6,
   4, 12, 20, 24, 26, 24, 20, 12,  4,
   2, 10, 16, 18, 20, 18, 16, 10,  2,
  -4,  4,  8, 10, 12, 10,  8,  4, -4,
  -8, -4,  2,  4,  6,  4,  2, -4, -8
};

static const int16_t PST_SOLDIER[90] = {
   15, 22, 28, 34, 38, 34, 28, 22, 15,
   48, 66, 82, 94, 98, 94, 82, 66, 48,
   46, 64, 80, 92, 96, 92, 80, 64, 46,
   40, 56, 70, 82, 86, 82, 70, 56, 40,
   30, 44, 56, 66, 70, 66, 56, 44, 30,
    2,  6, 10, 14, 18, 14, 10,  6,  2,
    0,  4,  8, 10, 14, 10,  8,  4,  0,
   -2,  0,  4,  6,  8,  6,  4,  0, -2,
   -4, -2,  0,  2,  4,  2,  0, -2, -4,
   -6, -4, -2,  0,  0,  0, -2, -4, -6
};

typedef struct {
  int row, col, slot_side, slot_type;
} InitSlot;

static const InitSlot INITIAL_SLOTS[32] = {
  {0, 0, SIDE_BLACK, PT_CHARIOT}, {0, 1, SIDE_BLACK, PT_HORSE},
  {0, 2, SIDE_BLACK, PT_ELEPHANT}, {0, 3, SIDE_BLACK, PT_ADVISOR},
  {0, 4, SIDE_BLACK, PT_KING}, {0, 5, SIDE_BLACK, PT_ADVISOR},
  {0, 6, SIDE_BLACK, PT_ELEPHANT}, {0, 7, SIDE_BLACK, PT_HORSE},
  {0, 8, SIDE_BLACK, PT_CHARIOT},
  {2, 1, SIDE_BLACK, PT_CANNON}, {2, 7, SIDE_BLACK, PT_CANNON},
  {3, 0, SIDE_BLACK, PT_SOLDIER}, {3, 2, SIDE_BLACK, PT_SOLDIER},
  {3, 4, SIDE_BLACK, PT_SOLDIER}, {3, 6, SIDE_BLACK, PT_SOLDIER},
  {3, 8, SIDE_BLACK, PT_SOLDIER},
  {6, 0, SIDE_RED, PT_SOLDIER}, {6, 2, SIDE_RED, PT_SOLDIER},
  {6, 4, SIDE_RED, PT_SOLDIER}, {6, 6, SIDE_RED, PT_SOLDIER},
  {6, 8, SIDE_RED, PT_SOLDIER},
  {7, 1, SIDE_RED, PT_CANNON}, {7, 7, SIDE_RED, PT_CANNON},
  {9, 0, SIDE_RED, PT_CHARIOT}, {9, 1, SIDE_RED, PT_HORSE},
  {9, 2, SIDE_RED, PT_ELEPHANT}, {9, 3, SIDE_RED, PT_ADVISOR},
  {9, 4, SIDE_RED, PT_KING}, {9, 5, SIDE_RED, PT_ADVISOR},
  {9, 6, SIDE_RED, PT_ELEPHANT}, {9, 7, SIDE_RED, PT_HORSE},
  {9, 8, SIDE_RED, PT_CHARIOT}
};

/* ============================================================================
 * NNUE 模型结构（支持 v1 与 v2 双视角，支持自定义兵种价值）
 * ============================================================================ */

typedef struct {
  int enabled;
  int version;
  int sparse_dim;
  int h1;
  int h2;
  float output_scale;
  float blend_weight;
  int has_piece_values;
  int piece_values[8];
  float *w1_sparse; /* [sparse_dim * h1] */
  float *w1_dense;  /* [NNUE_DENSE_DIM * h1] */
  float *b1;        /* [h1] */
  float *w2;        /* [w2_rows * h2] */
  float *b2;        /* [h2] */
  float *w3;        /* [h2] */
  float b3;
} NnueModel;

static NnueModel g_models[2] = {{0}, {0}};
static int g_is_faction = 0;

#ifdef _WIN32
#define JIEQI_API __declspec(dllexport)
#else
#define JIEQI_API
#endif

JIEQI_API void set_game_variant(int is_faction) {
  g_is_faction = is_faction ? 1 : 0;
}

JIEQI_API void set_nnue_model(
    int slot,
    int version,
    int sparse_dim,
    int h1,
    int h2,
    float output_scale,
    float blend_weight,
    const float *w1_sparse,
    const float *w1_dense,
    const float *b1,
    const float *w2,
    const float *b2,
    const float *w3,
    float b3,
    const int32_t *piece_values) {
  if (slot < 0 || slot > 1) return;
  NnueModel *m = &g_models[slot];
  free(m->w1_sparse); free(m->w1_dense); free(m->b1);
  free(m->w2); free(m->b2); free(m->w3);
  memset(m, 0, sizeof(NnueModel));
  if (h1 <= 0 || h1 > MAX_H1 || h2 <= 0 || h2 > MAX_H2 || !w1_sparse) return;
  if (version != NNUE_V1_VERSION && version != NNUE_V2_VERSION) return;

  int w2_rows = (version == NNUE_V2_VERSION) ? (h1 * 2) : h1;
  m->enabled = 1;
  m->version = version;
  m->sparse_dim = sparse_dim;
  m->h1 = h1;
  m->h2 = h2;
  m->output_scale = output_scale;
  m->blend_weight = blend_weight;
  if (piece_values) {
    m->has_piece_values = 1;
    for (int i = 0; i < 8; i++) m->piece_values[i] = (int)piece_values[i];
  }
  m->w1_sparse = (float *)malloc((size_t)sparse_dim * h1 * sizeof(float));
  m->w1_dense  = (float *)malloc((size_t)NNUE_DENSE_DIM * h1 * sizeof(float));
  m->b1        = (float *)malloc((size_t)h1 * sizeof(float));
  m->w2        = (float *)malloc((size_t)w2_rows * h2 * sizeof(float));
  m->b2        = (float *)malloc((size_t)h2 * sizeof(float));
  m->w3        = (float *)malloc((size_t)h2 * sizeof(float));
  memcpy(m->w1_sparse, w1_sparse, (size_t)sparse_dim * h1 * sizeof(float));
  memcpy(m->w1_dense, w1_dense, (size_t)NNUE_DENSE_DIM * h1 * sizeof(float));
  memcpy(m->b1, b1, (size_t)h1 * sizeof(float));
  memcpy(m->w2, w2, (size_t)w2_rows * h2 * sizeof(float));
  memcpy(m->b2, b2, (size_t)h2 * sizeof(float));
  memcpy(m->w3, w3, (size_t)h2 * sizeof(float));
  m->b3 = b3;
}

JIEQI_API void clear_nnue_model(int slot) {
  if (slot < 0 || slot > 1) return;
  NnueModel *m = &g_models[slot];
  free(m->w1_sparse); free(m->w1_dense); free(m->b1);
  free(m->w2); free(m->b2); free(m->w3);
  memset(m, 0, sizeof(NnueModel));
}

/* ============================================================================
 * PRNG (SplitMix64) & 棋盘基础工具
 * ============================================================================ */

static inline uint64_t next_rng(uint64_t *state) {
  uint64_t z = (*state += 0x9e3779b97f4a7c15ULL);
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  return z ^ (z >> 31);
}

static inline int is_revealed(int8_t c) { return c >= 1 && c <= 14; }
static inline int is_dark(int8_t c) { return c >= 15; }
static inline int apparent_side(int8_t c) {
  if (c <= 7) return SIDE_RED;
  if (c <= 14) return SIDE_BLACK;
  return c <= 21 ? SIDE_RED : SIDE_BLACK;
}
static inline int move_type(int8_t c) {
  if (c <= 7) return c;
  if (c <= 14) return c - 7;
  if (c <= 21) return c - 14;
  return c - 21;
}
static inline int8_t rev_code(int side, int pt) {
  return (int8_t)(side == SIDE_RED ? pt : pt + 7);
}
static inline int8_t dark_code(int slot_side, int slot_pt) {
  return (int8_t)(slot_side == SIDE_RED ? slot_pt + 14 : slot_pt + 21);
}
static inline int can_capture(int8_t target, int side, int is_faction) {
  if (target == EMPTY) return 1;
  if (target >= 15) return is_faction ? (apparent_side(target) != side) : 1;
  return (target <= 7 ? SIDE_RED : SIDE_BLACK) != side;
}
static inline int in_trad_palace(int r, int c, int side) {
  if (c < 3 || c > 5) return 0;
  return side == SIDE_RED ? (r >= 7 && r <= 9) : (r >= 0 && r <= 2);
}

typedef struct {
  uint64_t key;
  int16_t score;
  int8_t depth;
  uint8_t flag;
  uint16_t best_move;
  uint8_t gen;
} TTEntry;

/* 完整真实局面（供自对弈裁判使用；搜索时只复制公开字段，严禁泄密） */
typedef struct {
  int8_t pub_board[BOARD_SIZE]; /* 公开编码 0..28 */
  int8_t true_code[BOARD_SIZE]; /* 真实明子编码 1..14（仅暗子有效，裁判专用） */
  int turn;
  int is_faction;
  int red_king_sq;
  int black_king_sq;
  int palace_present[2];
  int palace_min_r[2], palace_max_r[2], palace_min_c[2], palace_max_c[2];
  int winner; /* -1 none, 0 red, 1 black */
  int draw;
  int move_count;
  int last_progress_ply;
  uint64_t pos_hashes[260];
  uint64_t pub_hashes[260];
  uint8_t hist_mover[260];
  uint8_t hist_check[260];
} RealGame;

/* 公开搜索状态（完全不含 true_code！） */
typedef struct {
  int8_t board[BOARD_SIZE];
  int turn;
  int is_faction;
  int red_king_sq;
  int black_king_sq;
  int palace_present[2];
  int palace_min_r[2], palace_max_r[2], palace_min_c[2], palace_max_c[2];
  int pool_counts[14];
  int root_pool_total;
  int hidden_total;
  int hidden_by_side[2];
  int red_pool_val;
  int black_pool_val;
  int red_pool_cnt;
  int black_pool_cnt;
  int red_nk_cnt;
  int black_nk_cnt;
  int red_nk_val;
  int black_nk_val;
  int faction_dark_nk_val[2];
  int piece_val[8];
  int hidden_king_pool_val;
  const NnueModel *nnue;
  float acc_red[MAX_PLY + 4][MAX_H1];
  float acc_black[MAX_PLY + 4][MAX_H1];
  int acc_ply;
  uint64_t hash;
  uint16_t killers[MAX_PLY + 2][2];
  TTEntry *tt;
  uint8_t tt_gen;
  int nodes;
} PubSearch;

static uint64_t g_zobrist[29][BOARD_SIZE];
static uint64_t g_zobrist_side;
static uint64_t g_zobrist_faction;
static int g_zobrist_ready = 0;

static void init_zobrist(void) {
  if (g_zobrist_ready) return;
  uint64_t s = 0x123456789abcdef0ULL;
  for (int c = 0; c < 29; c++) {
    for (int sq = 0; sq < BOARD_SIZE; sq++) {
      g_zobrist[c][sq] = next_rng(&s);
    }
  }
  g_zobrist_side = next_rng(&s);
  g_zobrist_faction = next_rng(&s);
  g_zobrist_ready = 1;
}

static int is_square_attacked(
    const int8_t *board,
    const int palace_present[2],
    const int palace_min_r[2],
    const int palace_max_r[2],
    const int palace_min_c[2],
    const int palace_max_c[2],
    int target_sq,
    int attacker_side,
    int is_faction) {
  int8_t target = board[target_sq];
  if (target != EMPTY && !can_capture(target, attacker_side, is_faction)) return 0;

  int tr = target_sq / 9;
  int tc = target_sq % 9;
  int8_t enemy_king = rev_code(1 - attacker_side, PT_KING);
  int target_is_enemy_king = (target == enemy_king);

  for (int d = 0; d < 4; d++) {
    int dr = ORTHO_DR[d], dc = ORTHO_DC[d];
    int r = tr + dr, c = tc + dc, dist = 1, jumped = 0;
    while (r >= 0 && r < 10 && c >= 0 && c < 9) {
      int8_t p = board[r * 9 + c];
      if (p != EMPTY) {
        if (!jumped) {
          if (apparent_side(p) == attacker_side) {
            int mt = move_type(p);
            if (mt == PT_CHARIOT) return 1;
            if (mt == PT_KING) {
              if (is_revealed(p)) {
                if (target_is_enemy_king) return 1;
                if (dist == 1 && palace_present[attacker_side] &&
                    tr >= palace_min_r[attacker_side] && tr <= palace_max_r[attacker_side] &&
                    tc >= palace_min_c[attacker_side] && tc <= palace_max_c[attacker_side]) {
                  return 1;
                }
              } else if (dist == 1 && in_trad_palace(tr, tc, attacker_side)) {
                return 1;
              }
            }
          }
          jumped = 1;
        } else {
          if (apparent_side(p) == attacker_side && move_type(p) == PT_CANNON) return 1;
          break;
        }
      }
      r += dr; c += dc; dist++;
    }
  }

  int fwd = attacker_side == SIDE_RED ? -1 : 1;
  int back_r = tr - fwd;
  if (back_r >= 0 && back_r < 10) {
    int8_t p = board[back_r * 9 + tc];
    if (p != EMPTY && apparent_side(p) == attacker_side && move_type(p) == PT_SOLDIER) return 1;
  }
  int crossed = attacker_side == SIDE_RED ? (tr <= 4) : (tr >= 5);
  if (crossed) {
    int8_t rs = rev_code(attacker_side, PT_SOLDIER);
    if (tc > 0 && board[target_sq - 1] == rs) return 1;
    if (tc < 8 && board[target_sq + 1] == rs) return 1;
  }

  for (int i = 0; i < 8; i++) {
    int hr = tr + HORSE_ATK_DR[i], hc = tc + HORSE_ATK_DC[i];
    if (hr < 0 || hr >= 10 || hc < 0 || hc >= 9) continue;
    int8_t p = board[hr * 9 + hc];
    if (p != EMPTY && apparent_side(p) == attacker_side && move_type(p) == PT_HORSE) {
      if (board[(tr + HORSE_ATK_LEG_DR[i]) * 9 + (tc + HORSE_ATK_LEG_DC[i])] == EMPTY) return 1;
    }
  }

  for (int i = 0; i < 4; i++) {
    int ar = tr + DIAG_DR[i], ac = tc + DIAG_DC[i];
    if (ar < 0 || ar >= 10 || ac < 0 || ac >= 9) continue;
    int8_t p = board[ar * 9 + ac];
    if (p != EMPTY && apparent_side(p) == attacker_side && move_type(p) == PT_ADVISOR) {
      if (is_revealed(p) || in_trad_palace(tr, tc, attacker_side)) return 1;
    }
  }

  for (int i = 0; i < 4; i++) {
    int dr = DIAG_DR[i], dc = DIAG_DC[i];
    int er = tr + dr * 2, ec = tc + dc * 2;
    if (er < 0 || er >= 10 || ec < 0 || ec >= 9) continue;
    int8_t p = board[er * 9 + ec];
    if (p != EMPTY && apparent_side(p) == attacker_side && move_type(p) == PT_ELEPHANT) {
      if (board[(tr + dr) * 9 + (tc + dc)] == EMPTY) return 1;
    }
  }

  return 0;
}

static int gen_legal_moves_raw(
    int8_t *board,
    int side,
    int is_faction,
    int red_king_sq,
    int black_king_sq,
    const int palace_present[2],
    const int palace_min_r[2],
    const int palace_max_r[2],
    const int palace_min_c[2],
    const int palace_max_c[2],
    uint16_t *out_moves,
    int captures_only) {
  int count = 0;
  int own_ksq = side == SIDE_RED ? red_king_sq : black_king_sq;
  int enemy_ksq = side == SIDE_RED ? black_king_sq : red_king_sq;
  int8_t enemy_king_code = rev_code(1 - side, PT_KING);

  #define TRY_PUSH(FSQ, TSQ) do { \
    int8_t _t = board[TSQ]; \
    if ((!captures_only || _t != EMPTY) && (_t == EMPTY || can_capture(_t, side, is_faction))) { \
      int _ok = 1; \
      if (own_ksq >= 0 && _t != enemy_king_code) { \
        int8_t _m = board[FSQ]; \
        board[FSQ] = EMPTY; board[TSQ] = _m; \
        int _ks = ((FSQ) == own_ksq) ? (TSQ) : own_ksq; \
        _ok = !is_square_attacked(board, palace_present, palace_min_r, palace_max_r, palace_min_c, palace_max_c, _ks, 1 - side, is_faction); \
        board[FSQ] = _m; board[TSQ] = _t; \
      } \
      if (_ok) out_moves[count++] = (uint16_t)(((FSQ) << 7) | (TSQ)); \
    } \
  } while (0)

  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    int8_t p = board[sq];
    if (p == EMPTY || apparent_side(p) != side) continue;
    int r = sq / 9, c = sq % 9;
    int rev = is_revealed(p);
    int mt = move_type(p);

    if (mt == PT_KING) {
      for (int d = 0; d < 4; d++) {
        int nr = r + ORTHO_DR[d], nc = c + ORTHO_DC[d];
        if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
        if (rev) {
          if (palace_present[side] && nr >= palace_min_r[side] && nr <= palace_max_r[side] &&
              nc >= palace_min_c[side] && nc <= palace_max_c[side]) {
            TRY_PUSH(sq, nr * 9 + nc);
          }
        } else if (in_trad_palace(nr, nc, side)) {
          TRY_PUSH(sq, nr * 9 + nc);
        }
      }
      if (rev && enemy_ksq >= 0) {
        int ekr = enemy_ksq / 9, ekc = enemy_ksq % 9;
        if (ekr == r || ekc == c) {
          int dr = (ekr > r) - (ekr < r);
          int dc = (ekc > c) - (ekc < c);
          int nr = r + dr, nc = c + dc, blocked = 0;
          while (nr != ekr || nc != ekc) {
            if (board[nr * 9 + nc] != EMPTY) { blocked = 1; break; }
            nr += dr; nc += dc;
          }
          if (!blocked) TRY_PUSH(sq, enemy_ksq);
        }
      }
    } else if (mt == PT_ADVISOR) {
      for (int d = 0; d < 4; d++) {
        int nr = r + DIAG_DR[d], nc = c + DIAG_DC[d];
        if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
        if (rev || in_trad_palace(nr, nc, side)) TRY_PUSH(sq, nr * 9 + nc);
      }
    } else if (mt == PT_ELEPHANT) {
      for (int d = 0; d < 4; d++) {
        int dr = DIAG_DR[d], dc = DIAG_DC[d];
        int nr = r + dr * 2, nc = c + dc * 2;
        if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
        if (board[(r + dr) * 9 + (c + dc)] == EMPTY) TRY_PUSH(sq, nr * 9 + nc);
      }
    } else if (mt == PT_HORSE) {
      for (int i = 0; i < 8; i++) {
        int nr = r + HORSE_MOVE_DR[i], nc = c + HORSE_MOVE_DC[i];
        if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
        if (board[(r + HORSE_MOVE_LEG_DR[i]) * 9 + (c + HORSE_MOVE_LEG_DC[i])] == EMPTY) {
          TRY_PUSH(sq, nr * 9 + nc);
        }
      }
    } else if (mt == PT_CHARIOT) {
      for (int d = 0; d < 4; d++) {
        int dr = ORTHO_DR[d], dc = ORTHO_DC[d];
        int nr = r + dr, nc = c + dc;
        while (nr >= 0 && nr < 10 && nc >= 0 && nc < 9) {
          int nsq = nr * 9 + nc;
          int8_t t = board[nsq];
          if (t == EMPTY) {
            if (!captures_only) TRY_PUSH(sq, nsq);
          } else {
            if (can_capture(t, side, is_faction)) TRY_PUSH(sq, nsq);
            break;
          }
          nr += dr; nc += dc;
        }
      }
    } else if (mt == PT_CANNON) {
      for (int d = 0; d < 4; d++) {
        int dr = ORTHO_DR[d], dc = ORTHO_DC[d];
        int nr = r + dr, nc = c + dc, jumped = 0;
        while (nr >= 0 && nr < 10 && nc >= 0 && nc < 9) {
          int nsq = nr * 9 + nc;
          int8_t t = board[nsq];
          if (!jumped) {
            if (t == EMPTY) {
              if (!captures_only) TRY_PUSH(sq, nsq);
            } else {
              jumped = 1;
            }
          } else if (t != EMPTY) {
            if (can_capture(t, side, is_faction)) TRY_PUSH(sq, nsq);
            break;
          }
          nr += dr; nc += dc;
        }
      }
    } else if (mt == PT_SOLDIER) {
      int fwd = side == SIDE_RED ? -1 : 1;
      int fr = r + fwd;
      if (fr >= 0 && fr < 10) TRY_PUSH(sq, fr * 9 + c);
      int crossed = side == SIDE_RED ? (r <= 4) : (r >= 5);
      if (rev && crossed) {
        if (c > 0) TRY_PUSH(sq, sq - 1);
        if (c < 8) TRY_PUSH(sq, sq + 1);
      }
    }
  }
  #undef TRY_PUSH
  return count;
}

/* ============================================================================
 * NNUE v1/v2 特征提取与双视角增量累加器（与 src/engine/nnue.ts & ai.ts 位对齐）
 * ============================================================================ */

static inline int board_piece_sparse_idx(int8_t p, int sq, int stm) {
  int r = sq / 9, c = sq % 9;
  int norm_r = stm == SIDE_RED ? r : (9 - r);
  int norm_sq = norm_r * 9 + c;
  int ch;
  if (is_revealed(p)) {
    int side = p <= 7 ? SIDE_RED : SIDE_BLACK;
    int pt_idx = (side == SIDE_RED ? p : p - 7) - 1;
    ch = (side == stm ? 0 : 7) + pt_idx;
  } else {
    int slot_side = p <= 21 ? SIDE_RED : SIDE_BLACK;
    int pt_idx = (slot_side == SIDE_RED ? p - 14 : p - 21) - 1;
    ch = (slot_side == stm ? 14 : 21) + pt_idx;
  }
  return ch * 90 + norm_sq;
}

static inline int rel_king_feature_idx(int8_t p, int sq, int king_sq, int stm, int is_own_king) {
  if (king_sq < 0 || sq == king_sq) return -1;
  int r = sq / 9, c = sq % 9;
  int norm_r = stm == SIDE_RED ? r : (9 - r);
  int kr = king_sq / 9, kc = king_sq % 9;
  int king_norm_r = stm == SIDE_RED ? kr : (9 - kr);

  int dr = norm_r - king_norm_r;
  int dc = c - kc;
  if (dr == 0 && dc == 0) return -1;

  int slot;
  if (dr >= -2 && dr <= 2 && dc >= -2 && dc <= 2) {
    int raw = (dr + 2) * 5 + (dc + 2);
    slot = raw < 12 ? raw : raw - 1;
  } else if (dr == 0) {
    slot = dc < 0 ? 24 : 25;
  } else if (dc == 0) {
    slot = dr < 0 ? 26 : 27;
  } else {
    return -1;
  }

  int cat;
  if (is_revealed(p)) {
    int side = p <= 7 ? SIDE_RED : SIDE_BLACK;
    int pt_idx = (side == SIDE_RED ? p : p - 7) - 1;
    cat = (side == stm ? 0 : 7) + pt_idx;
  } else {
    int slot_side = p <= 21 ? SIDE_RED : SIDE_BLACK;
    cat = slot_side == stm ? 14 : 15;
  }

  int offset = is_own_king ? NNUE_REL_OWN_KING_OFFSET : NNUE_REL_ENEMY_KING_OFFSET;
  return offset + cat * NNUE_REL_KING_SLOTS + slot;
}

static void fill_nnue_dense(const PubSearch *ps, int stm, float *dense_out) {
  int enemy = 1 - stm;
  int own_off = stm * 7;
  int en_off = enemy * 7;
  int own_ksq = stm == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;
  int en_ksq = enemy == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;

  if (ps->is_faction) {
    int own_hid = ps->hidden_by_side[stm];
    int en_hid = ps->hidden_by_side[enemy];
    int own_kh = (ps->pool_counts[own_off] > 0 && own_hid > 0) ? 1 : 0;
    int en_kh = (ps->pool_counts[en_off] > 0 && en_hid > 0) ? 1 : 0;
    int own_rem_nk = own_hid > own_kh ? (own_hid - own_kh) : 0;
    int en_rem_nk = en_hid > en_kh ? (en_hid - en_kh) : 0;
    int own_root_nk = stm == SIDE_RED ? ps->red_nk_cnt : ps->black_nk_cnt;
    int en_root_nk = enemy == SIDE_RED ? ps->red_nk_cnt : ps->black_nk_cnt;
    float own_nk_scale = own_root_nk > 0 ? ((float)own_rem_nk / (float)own_root_nk) : 0.0f;
    float en_nk_scale = en_root_nk > 0 ? ((float)en_rem_nk / (float)en_root_nk) : 0.0f;

    dense_out[0] = (float)own_kh;
    dense_out[7] = (float)en_kh;
    for (int i = 1; i < 7; i++) {
      dense_out[i] = (ps->pool_counts[own_off + i] * own_nk_scale) / MAX_COUNTS[i];
      dense_out[7 + i] = (ps->pool_counts[en_off + i] * en_nk_scale) / MAX_COUNTS[i];
    }
    dense_out[14] = (float)own_hid / 16.0f;
    dense_out[15] = (float)en_hid / 16.0f;
    dense_out[16] = own_kh > 0 ? fminf(1.0f, 1.0f / (float)own_hid) : 0.0f;
    dense_out[17] = en_kh > 0 ? fminf(1.0f, 1.0f / (float)en_hid) : 0.0f;
    dense_out[18] = (own_ksq >= 0 && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, own_ksq, enemy, 1)) ? 1.0f : 0.0f;
    dense_out[19] = (en_ksq >= 0 && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, en_ksq, stm, 1)) ? 1.0f : 0.0f;
    return;
  }

  float scale = ps->root_pool_total > 0 ? ((float)ps->hidden_total / (float)ps->root_pool_total) : 0.0f;
  float own_hidden_est = 0.0f;
  for (int i = 0; i < 7; i++) {
    float oc = ps->pool_counts[own_off + i] * scale;
    float ec = ps->pool_counts[en_off + i] * scale;
    dense_out[i] = oc / MAX_COUNTS[i];
    dense_out[7 + i] = ec / MAX_COUNTS[i];
    own_hidden_est += oc;
  }
  float tot = (float)ps->hidden_total;
  dense_out[14] = tot / 32.0f;
  dense_out[15] = tot > 0.0f ? fminf(1.0f, own_hidden_est / tot) : 0.0f;
  dense_out[16] = tot > 0.0f ? fminf(1.0f, (ps->pool_counts[own_off] * scale) / tot) : 0.0f;
  dense_out[17] = tot > 0.0f ? fminf(1.0f, (ps->pool_counts[en_off] * scale) / tot) : 0.0f;

  dense_out[18] = (own_ksq >= 0 && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, own_ksq, enemy, 0)) ? 1.0f : 0.0f;
  dense_out[19] = (en_ksq >= 0 && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, en_ksq, stm, 0)) ? 1.0f : 0.0f;
}

static int extract_nnue_v2_features(
    const PubSearch *ps,
    uint16_t *sparse_out,
    float *dense_out) {
  int stm = ps->turn;
  int enemy = 1 - stm;
  int cnt = 0;
  int own_ksq = stm == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;
  int en_ksq = enemy == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;

  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    int8_t p = ps->board[sq];
    if (p == EMPTY) continue;
    if (cnt < MAX_ACTIVE_SPARSE) sparse_out[cnt++] = (uint16_t)board_piece_sparse_idx(p, sq, stm);
    if (own_ksq >= 0 && cnt < MAX_ACTIVE_SPARSE) {
      int f = rel_king_feature_idx(p, sq, own_ksq, stm, 1);
      if (f >= 0) sparse_out[cnt++] = (uint16_t)f;
    }
    if (en_ksq >= 0 && cnt < MAX_ACTIVE_SPARSE) {
      int f = rel_king_feature_idx(p, sq, en_ksq, stm, 0);
      if (f >= 0) sparse_out[cnt++] = (uint16_t)f;
    }
  }

  if (cnt < MAX_ACTIVE_SPARSE) {
    if (!ps->palace_present[stm]) {
      sparse_out[cnt++] = (uint16_t)NNUE_OWN_PALACE_OFFSET;
    } else {
      int norm_min_r = stm == SIDE_RED ? ps->palace_min_r[stm] : (7 - ps->palace_min_r[stm]);
      sparse_out[cnt++] = (uint16_t)(NNUE_OWN_PALACE_OFFSET + 1 + norm_min_r * 7 + ps->palace_min_c[stm]);
    }
  }

  if (cnt < MAX_ACTIVE_SPARSE) {
    if (!ps->palace_present[enemy]) {
      sparse_out[cnt++] = (uint16_t)NNUE_ENEMY_PALACE_OFFSET;
    } else {
      int norm_min_r = stm == SIDE_RED ? ps->palace_min_r[enemy] : (7 - ps->palace_min_r[enemy]);
      sparse_out[cnt++] = (uint16_t)(NNUE_ENEMY_PALACE_OFFSET + 1 + norm_min_r * 7 + ps->palace_min_c[enemy]);
    }
  }

  fill_nnue_dense(ps, stm, dense_out);
  return cnt;
}

static void refresh_nnue_acc(PubSearch *ps, int target_ply) {
  const NnueModel *m = ps->nnue;
  if (!m || !m->enabled || ps->acc_ply >= MAX_PLY + 2) return;
  int h1 = m->h1;
  const float *b1 = m->b1;
  const float *w1s = m->w1_sparse;
  float *accR = ps->acc_red[target_ply];
  float *accB = ps->acc_black[target_ply];

  for (int j = 0; j < h1; j++) {
    accR[j] = b1[j];
    accB[j] = b1[j];
  }

  int is_v2 = (m->version == NNUE_V2_VERSION);
  int rk = ps->red_king_sq;
  int bk = ps->black_king_sq;

  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    int8_t p = ps->board[sq];
    if (p == EMPTY) continue;
    const float *rowR = w1s + (size_t)board_piece_sparse_idx(p, sq, SIDE_RED) * h1;
    const float *rowB = w1s + (size_t)board_piece_sparse_idx(p, sq, SIDE_BLACK) * h1;
    for (int j = 0; j < h1; j++) {
      accR[j] += rowR[j];
      accB[j] += rowB[j];
    }
    if (is_v2) {
      if (rk >= 0) {
        int fRO = rel_king_feature_idx(p, sq, rk, SIDE_RED, 1);
        if (fRO >= 0) {
          const float *row = w1s + (size_t)fRO * h1;
          for (int j = 0; j < h1; j++) accR[j] += row[j];
        }
        int fBE = rel_king_feature_idx(p, sq, rk, SIDE_BLACK, 0);
        if (fBE >= 0) {
          const float *row = w1s + (size_t)fBE * h1;
          for (int j = 0; j < h1; j++) accB[j] += row[j];
        }
      }
      if (bk >= 0) {
        int fRE = rel_king_feature_idx(p, sq, bk, SIDE_RED, 0);
        if (fRE >= 0) {
          const float *row = w1s + (size_t)fRE * h1;
          for (int j = 0; j < h1; j++) accR[j] += row[j];
        }
        int fBO = rel_king_feature_idx(p, sq, bk, SIDE_BLACK, 1);
        if (fBO >= 0) {
          const float *row = w1s + (size_t)fBO * h1;
          for (int j = 0; j < h1; j++) accB[j] += row[j];
        }
      }
    }
  }

  int r_own = !ps->palace_present[SIDE_RED]
      ? NNUE_OWN_PALACE_OFFSET
      : NNUE_OWN_PALACE_OFFSET + 1 + ps->palace_min_r[SIDE_RED] * 7 + ps->palace_min_c[SIDE_RED];
  int r_en = !ps->palace_present[SIDE_BLACK]
      ? NNUE_ENEMY_PALACE_OFFSET
      : NNUE_ENEMY_PALACE_OFFSET + 1 + ps->palace_min_r[SIDE_BLACK] * 7 + ps->palace_min_c[SIDE_BLACK];
  int b_own = !ps->palace_present[SIDE_BLACK]
      ? NNUE_OWN_PALACE_OFFSET
      : NNUE_OWN_PALACE_OFFSET + 1 + (7 - ps->palace_min_r[SIDE_BLACK]) * 7 + ps->palace_min_c[SIDE_BLACK];
  int b_en = !ps->palace_present[SIDE_RED]
      ? NNUE_ENEMY_PALACE_OFFSET
      : NNUE_ENEMY_PALACE_OFFSET + 1 + (7 - ps->palace_min_r[SIDE_RED]) * 7 + ps->palace_min_c[SIDE_RED];

  const float *r_o_row = w1s + (size_t)r_own * h1;
  const float *r_e_row = w1s + (size_t)r_en * h1;
  const float *b_o_row = w1s + (size_t)b_own * h1;
  const float *b_e_row = w1s + (size_t)b_en * h1;
  for (int j = 0; j < h1; j++) {
    accR[j] += r_o_row[j] + r_e_row[j];
    accB[j] += b_o_row[j] + b_e_row[j];
  }
}

static inline void apply_rel_delta(float *acc, const float *w1s, int h1, int feat, int sign) {
  if (feat < 0) return;
  const float *row = w1s + (size_t)feat * h1;
  if (sign > 0) {
    for (int j = 0; j < h1; j++) acc[j] += row[j];
  } else {
    for (int j = 0; j < h1; j++) acc[j] -= row[j];
  }
}

static void push_nnue_acc_move(
    PubSearch *ps,
    int fsq,
    int tsq,
    int8_t moved,
    int8_t cap,
    int8_t placed) {
  const NnueModel *m = ps->nnue;
  if (!m || !m->enabled || ps->acc_ply >= MAX_PLY + 2) return;

  if (m->version == NNUE_V2_VERSION &&
      (moved == PT_KING || moved == PT_KING + 7 || cap == PT_KING || cap == PT_KING + 7)) {
    refresh_nnue_acc(ps, ps->acc_ply + 1);
    ps->acc_ply++;
    return;
  }

  int h1 = m->h1;
  const float *w1s = m->w1_sparse;
  float *srcR = ps->acc_red[ps->acc_ply];
  float *dstR = ps->acc_red[ps->acc_ply + 1];
  float *srcB = ps->acc_black[ps->acc_ply];
  float *dstB = ps->acc_black[ps->acc_ply + 1];

  const float *subFR = w1s + (size_t)board_piece_sparse_idx(moved, fsq, SIDE_RED) * h1;
  const float *subFB = w1s + (size_t)board_piece_sparse_idx(moved, fsq, SIDE_BLACK) * h1;
  const float *addTR = w1s + (size_t)board_piece_sparse_idx(placed, tsq, SIDE_RED) * h1;
  const float *addTB = w1s + (size_t)board_piece_sparse_idx(placed, tsq, SIDE_BLACK) * h1;

  if (cap != EMPTY) {
    const float *subCR = w1s + (size_t)board_piece_sparse_idx(cap, tsq, SIDE_RED) * h1;
    const float *subCB = w1s + (size_t)board_piece_sparse_idx(cap, tsq, SIDE_BLACK) * h1;
    for (int j = 0; j < h1; j++) {
      dstR[j] = srcR[j] - subFR[j] - subCR[j] + addTR[j];
      dstB[j] = srcB[j] - subFB[j] - subCB[j] + addTB[j];
    }
  } else {
    for (int j = 0; j < h1; j++) {
      dstR[j] = srcR[j] - subFR[j] + addTR[j];
      dstB[j] = srcB[j] - subFB[j] + addTB[j];
    }
  }

  if (m->version == NNUE_V2_VERSION) {
    int rk = ps->red_king_sq;
    int bk = ps->black_king_sq;
    if (rk >= 0) {
      apply_rel_delta(dstR, w1s, h1, rel_king_feature_idx(moved, fsq, rk, SIDE_RED, 1), -1);
      apply_rel_delta(dstB, w1s, h1, rel_king_feature_idx(moved, fsq, rk, SIDE_BLACK, 0), -1);
      if (cap != EMPTY) {
        apply_rel_delta(dstR, w1s, h1, rel_king_feature_idx(cap, tsq, rk, SIDE_RED, 1), -1);
        apply_rel_delta(dstB, w1s, h1, rel_king_feature_idx(cap, tsq, rk, SIDE_BLACK, 0), -1);
      }
      apply_rel_delta(dstR, w1s, h1, rel_king_feature_idx(placed, tsq, rk, SIDE_RED, 1), 1);
      apply_rel_delta(dstB, w1s, h1, rel_king_feature_idx(placed, tsq, rk, SIDE_BLACK, 0), 1);
    }
    if (bk >= 0) {
      apply_rel_delta(dstR, w1s, h1, rel_king_feature_idx(moved, fsq, bk, SIDE_RED, 0), -1);
      apply_rel_delta(dstB, w1s, h1, rel_king_feature_idx(moved, fsq, bk, SIDE_BLACK, 1), -1);
      if (cap != EMPTY) {
        apply_rel_delta(dstR, w1s, h1, rel_king_feature_idx(cap, tsq, bk, SIDE_RED, 0), -1);
        apply_rel_delta(dstB, w1s, h1, rel_king_feature_idx(cap, tsq, bk, SIDE_BLACK, 1), -1);
      }
      apply_rel_delta(dstR, w1s, h1, rel_king_feature_idx(placed, tsq, bk, SIDE_RED, 0), 1);
      apply_rel_delta(dstB, w1s, h1, rel_king_feature_idx(placed, tsq, bk, SIDE_BLACK, 1), 1);
    }
  }

  ps->acc_ply++;
}

static float nnue_forward_from_acc(const PubSearch *ps) {
  const NnueModel *m = ps->nnue;
  int h1 = m->h1;
  int h2 = m->h2;
  int stm = ps->turn;
  const float *w1d = m->w1_dense;

  if (m->version == NNUE_V1_VERSION) {
    float dn[NNUE_DENSE_DIM];
    fill_nnue_dense(ps, stm, dn);
    const float *acc = stm == SIDE_RED ? ps->acc_red[ps->acc_ply] : ps->acc_black[ps->acc_ply];
    float h1_buf[MAX_H1];
    float h2_buf[MAX_H2];
    for (int j = 0; j < h1; j++) h1_buf[j] = acc[j];
    for (int k = 0; k < NNUE_DENSE_DIM; k++) {
      float v = dn[k];
      if (v == 0.0f) continue;
      const float *row = w1d + (size_t)k * h1;
      for (int j = 0; j < h1; j++) h1_buf[j] += v * row[j];
    }
    for (int j = 0; j < h1; j++) {
      float x = h1_buf[j];
      h1_buf[j] = x <= 0.0f ? 0.0f : (x >= 1.0f ? 1.0f : x * x);
    }
    for (int q = 0; q < h2; q++) h2_buf[q] = m->b2[q];
    for (int j = 0; j < h1; j++) {
      float a = h1_buf[j];
      if (a == 0.0f) continue;
      const float *row = m->w2 + (size_t)j * h2;
      for (int q = 0; q < h2; q++) h2_buf[q] += a * row[q];
    }
    float out = m->b3;
    for (int q = 0; q < h2; q++) {
      float x = h2_buf[q];
      if (x <= 0.0f) continue;
      if (x > 1.0f) x = 1.0f;
      out += x * m->w3[q];
    }
    float cp = out * m->output_scale;
    if (cp > 3500.0f) cp = 3500.0f;
    if (cp < -3500.0f) cp = -3500.0f;
    return cp;
  }

  /* v2 dual-perspective */
  float dn_stm[NNUE_DENSE_DIM], dn_nstm[NNUE_DENSE_DIM];
  fill_nnue_dense(ps, stm, dn_stm);
  for (int i = 0; i < 7; i++) {
    dn_nstm[i] = dn_stm[7 + i];
    dn_nstm[7 + i] = dn_stm[i];
  }
  if (ps->is_faction) {
    dn_nstm[14] = dn_stm[15];
    dn_nstm[15] = dn_stm[14];
  } else {
    dn_nstm[14] = dn_stm[14];
    dn_nstm[15] = dn_stm[14] > 0.0f ? fmaxf(0.0f, 1.0f - dn_stm[15]) : 0.0f;
  }
  dn_nstm[16] = dn_stm[17];
  dn_nstm[17] = dn_stm[16];
  dn_nstm[18] = dn_stm[19];
  dn_nstm[19] = dn_stm[18];

  const float *acc_stm = stm == SIDE_RED ? ps->acc_red[ps->acc_ply] : ps->acc_black[ps->acc_ply];
  const float *acc_nstm = stm == SIDE_RED ? ps->acc_black[ps->acc_ply] : ps->acc_red[ps->acc_ply];

  float h1_stm[MAX_H1], h1_nstm[MAX_H1];
  float h2_buf[MAX_H2];

  for (int j = 0; j < h1; j++) {
    h1_stm[j] = acc_stm[j];
    h1_nstm[j] = acc_nstm[j];
  }
  for (int k = 0; k < NNUE_DENSE_DIM; k++) {
    float vs = dn_stm[k];
    float vn = dn_nstm[k];
    if (vs == 0.0f && vn == 0.0f) continue;
    const float *row = w1d + (size_t)k * h1;
    if (vs != 0.0f && vn != 0.0f) {
      for (int j = 0; j < h1; j++) {
        h1_stm[j] += vs * row[j];
        h1_nstm[j] += vn * row[j];
      }
    } else if (vs != 0.0f) {
      for (int j = 0; j < h1; j++) h1_stm[j] += vs * row[j];
    } else {
      for (int j = 0; j < h1; j++) h1_nstm[j] += vn * row[j];
    }
  }
  for (int j = 0; j < h1; j++) {
    float xs = h1_stm[j];
    h1_stm[j] = xs <= 0.0f ? 0.0f : (xs >= 1.0f ? 1.0f : xs * xs);
    float xn = h1_nstm[j];
    h1_nstm[j] = xn <= 0.0f ? 0.0f : (xn >= 1.0f ? 1.0f : xn * xn);
  }

  for (int q = 0; q < h2; q++) h2_buf[q] = m->b2[q];
  for (int j = 0; j < h1; j++) {
    float a = h1_stm[j];
    if (a == 0.0f) continue;
    const float *row = m->w2 + (size_t)j * h2;
    for (int q = 0; q < h2; q++) h2_buf[q] += a * row[q];
  }
  const float *w2_nstm = m->w2 + (size_t)h1 * h2;
  for (int j = 0; j < h1; j++) {
    float a = h1_nstm[j];
    if (a == 0.0f) continue;
    const float *row = w2_nstm + (size_t)j * h2;
    for (int q = 0; q < h2; q++) h2_buf[q] += a * row[q];
  }

  float out = m->b3;
  for (int q = 0; q < h2; q++) {
    float x = h2_buf[q];
    if (x <= 0.0f) continue;
    if (x > 1.0f) x = 1.0f;
    out += x * m->w3[q];
  }
  float cp = out * m->output_scale;
  if (cp > 3500.0f) cp = 3500.0f;
  if (cp < -3500.0f) cp = -3500.0f;
  return cp;
}

/* ============================================================================
 * 手工估值 + NNUE 融合 + 概率风险模型
 * ============================================================================ */

static int eval_dynamic_king_safety(const PubSearch *ps, int side, int king_sq) {
  const int8_t *board = ps->board;
  int kr = king_sq / 9, kc = king_sq % 9;
  int enemy = 1 - side;
  int score = 0;

  int r_min = kr - 2; if (r_min < 0) r_min = 0;
  int r_max = kr + 2; if (r_max > 9) r_max = 9;
  int c_min = kc - 2; if (c_min < 0) c_min = 0;
  int c_max = kc + 2; if (c_max > 8) c_max = 8;
  int defenders = 0, attackers = 0;

  for (int r = r_min; r <= r_max; r++) {
    for (int c = c_min; c <= c_max; c++) {
      int sq = r * 9 + c;
      if (sq == king_sq) continue;
      int8_t p = board[sq];
      if (p == EMPTY) continue;
      int dist = abs(r - kr) + abs(c - kc);
      if (is_revealed(p)) {
        int pside = apparent_side(p);
        int pt = move_type(p);
        if (pside == side) {
          defenders++;
          if (pt == PT_ADVISOR) score += dist <= 2 ? 32 : 18;
          else if (pt == PT_ELEPHANT) score += 22;
          else if (pt == PT_HORSE || pt == PT_CANNON) score += 14;
          else score += 8;
        } else {
          attackers++;
          if (pt == PT_CHARIOT) score -= dist <= 2 ? 78 : 48;
          else if (pt == PT_HORSE) score -= dist <= 3 ? 52 : 30;
          else if (pt == PT_CANNON) score -= 42;
          else if (pt == PT_SOLDIER) score -= dist <= 2 ? 44 : 22;
          else if (pt == PT_ADVISOR) score -= dist <= 2 ? 28 : 14;
          else if (pt == PT_ELEPHANT) score -= 20;
        }
      } else {
        if (!ps->is_faction) {
          if (dist <= 2) score -= 10;
        } else if (apparent_side(p) == enemy && dist <= 2) {
          score -= 14;
        }
      }
    }
  }

  if (attackers >= 2) score -= attackers * attackers * 14;
  if (defenders == 0 && attackers >= 1) score -= 36;

  if (ps->palace_present[side]) {
    int safe_steps = 0;
    int unattacked_steps = 0;
    int check_atk_esc = attackers >= 1;
    for (int d = 0; d < 4; d++) {
      int nr = kr + ORTHO_DR[d], nc = kc + ORTHO_DC[d];
      if (nr >= ps->palace_min_r[side] && nr <= ps->palace_max_r[side] &&
          nc >= ps->palace_min_c[side] && nc <= ps->palace_max_c[side]) {
        int nsq = nr * 9 + nc;
        int8_t t = board[nsq];
        if (t == EMPTY || can_capture(t, side, ps->is_faction)) {
          safe_steps++;
          if (check_atk_esc && !is_square_attacked(board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, nsq, enemy, ps->is_faction)) {
            unattacked_steps++;
          }
        }
      }
    }
    if (safe_steps == 0) score -= 55;
    else if (safe_steps == 1) score -= 20;
    else score += safe_steps * 8;
    if (check_atk_esc) {
      if (unattacked_steps == 0) score -= 45;
      else if (unattacked_steps == 1) score -= 14;
    }
  }

  for (int d = 0; d < 4; d++) {
    int dr = ORTHO_DR[d], dc = ORTHO_DC[d];
    int r = kr + dr, c = kc + dc, blockers = 0;
    int first_own_pt = 0;
    while (r >= 0 && r < 10 && c >= 0 && c < 9) {
      int8_t p = board[r * 9 + c];
      if (p != EMPTY) {
        if (is_revealed(p)) {
          int pside = apparent_side(p);
          int pt = move_type(p);
          if (pside == enemy) {
            if (blockers == 0 && pt == PT_CHARIOT) score -= 65;
            else if (blockers == 1 && pt == PT_CANNON) {
              score -= 55;
              if (first_own_pt > 0) score -= 22;
            } else if (blockers == 1 && pt == PT_CHARIOT) {
              score -= 22;
              if (first_own_pt > 0) score -= (first_own_pt == PT_CHARIOT ? 20 : 32);
            } else if (blockers == 2 && pt == PT_CANNON) {
              score -= 18;
              if (first_own_pt > 0) score -= 16;
            }
          } else if (blockers == 0) {
            first_own_pt = pt;
          }
        }
        blockers++;
        if (blockers >= 3) break;
      }
      r += dr; c += dc;
    }
  }

  return score;
}

static int eval_handcrafted(const PubSearch *ps) {
  int is_faction = ps->is_faction;
  int red = 0, black = 0, piece_cnt = 0;
  int red_dark_slots = 0, black_dark_slots = 0;
  int red_ch = 0, blk_ch = 0, red_ho = 0, blk_ho = 0, red_ca = 0, blk_ca = 0, red_ae = 0, blk_ae = 0;
  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    if (ps->board[sq] != EMPTY) piece_cnt++;
  }
  int cannon_adj = piece_cnt >= 16 ? 18 : piece_cnt <= 8 ? -42 : (piece_cnt - 12) * 6;
  int is_endgame = piece_cnt <= 12;
  int rkr = ps->red_king_sq >= 0 ? ps->red_king_sq / 9 : -1;
  int rkc = ps->red_king_sq >= 0 ? ps->red_king_sq % 9 : -1;
  int bkr = ps->black_king_sq >= 0 ? ps->black_king_sq / 9 : -1;
  int bkc = ps->black_king_sq >= 0 ? ps->black_king_sq % 9 : -1;

  int red_kh = ps->pool_counts[0] > 0;
  int blk_kh = ps->pool_counts[7] > 0;
  int chk_red_exp = is_faction && red_kh && ps->hidden_by_side[SIDE_RED] > 0 && ps->hidden_by_side[SIDE_RED] <= 6;
  int chk_blk_exp = is_faction && blk_kh && ps->hidden_by_side[SIDE_BLACK] > 0 && ps->hidden_by_side[SIDE_BLACK] <= 6;
  int chk_mix_red_snipe = !is_faction && red_kh && !blk_kh && ps->hidden_total > 0 && ps->hidden_total <= 16;
  int chk_mix_blk_snipe = !is_faction && blk_kh && !red_kh && ps->hidden_total > 0 && ps->hidden_total <= 16;

  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    int8_t p = ps->board[sq];
    if (p == EMPTY) continue;
    int r = sq / 9, c = sq % 9;
    if (is_revealed(p)) {
      int side = p <= 7 ? SIDE_RED : SIDE_BLACK;
      int pt = side == SIDE_RED ? p : p - 7;
      int val = (pt == PT_KING) ? 0 : PIECE_VAL[pt];
      int psq = side == SIDE_RED ? sq : (9 - r) * 9 + c;
      if (pt == PT_CHARIOT) val += PST_CHARIOT[psq];
      else if (pt == PT_HORSE) val += PST_HORSE[psq];
      else if (pt == PT_CANNON) { val += PST_CANNON[psq] + cannon_adj; if (side == SIDE_RED) red_ca++; else blk_ca++; }
      else if (pt == PT_ADVISOR) { val += PST_ADVISOR[psq]; if (side == SIDE_RED) red_ae++; else blk_ae++; }
      else if (pt == PT_ELEPHANT) { val += PST_ELEPHANT[psq]; if (side == SIDE_RED) red_ae++; else blk_ae++; }
      else if (pt == PT_SOLDIER) val += PST_SOLDIER[psq];

      int ekr = side == SIDE_RED ? bkr : rkr;
      int ekc = side == SIDE_RED ? bkc : rkc;
      if (ekr >= 0 && pt != PT_KING) {
        int dist = abs(r - ekr) + abs(c - ekc);
        if (pt == PT_CHARIOT) {
          if (r == ekr || c == ekc) val += 26;
          if (dist < 7) val += (7 - dist) * 5;
        } else if (pt == PT_CANNON) {
          if (r == ekr || c == ekc) val += 28;
        } else if (pt == PT_HORSE && dist < 6) {
          val += (6 - dist) * 6;
        } else if (pt == PT_SOLDIER) {
          int crossed = side == SIDE_RED ? (r <= 4) : (r >= 5);
          if (crossed && dist < 7) val += (7 - dist) * 7;
        } else if (pt == PT_ADVISOR || pt == PT_ELEPHANT) {
          if (dist < 5) val += (5 - dist) * 4;
        }
      }

      if (pt == PT_CHARIOT) {
        if (side == SIDE_RED) red_ch++; else blk_ch++;
        int open_steps = 0;
        for (int rr = r - 1; rr >= 0 && ps->board[rr * 9 + c] == EMPTY; rr--) open_steps++;
        for (int rr = r + 1; rr < 10 && ps->board[rr * 9 + c] == EMPTY; rr++) open_steps++;
        for (int cc = c - 1; cc >= 0 && ps->board[r * 9 + cc] == EMPTY; cc--) open_steps++;
        for (int cc = c + 1; cc < 9 && ps->board[r * 9 + cc] == EMPTY; cc++) open_steps++;
        if (open_steps > 10) open_steps = 10;
        val += open_steps * 4;
        if (open_steps <= 1) val -= 24;
      } else if (pt == PT_HORSE) {
        if (side == SIDE_RED) red_ho++; else blk_ho++;
        int free_legs = 0;
        if (r > 0 && ps->board[(r - 1) * 9 + c] == EMPTY) free_legs++;
        if (r < 9 && ps->board[(r + 1) * 9 + c] == EMPTY) free_legs++;
        if (c > 0 && ps->board[r * 9 + (c - 1)] == EMPTY) free_legs++;
        if (c < 8 && ps->board[r * 9 + (c + 1)] == EMPTY) free_legs++;
        val += (free_legs - 2) * 10;
      } else if (pt == PT_SOLDIER) {
        int is_bot = (side == SIDE_RED) ? (r == 0) : (r == 9);
        if (is_bot) {
          int en = 1 - side;
          if (ps->palace_present[en] && (side == SIDE_RED ? ps->palace_min_r[en] > 0 : ps->palace_max_r[en] < 9)) {
            val -= 48;
          }
        } else if (is_endgame && (side == SIDE_RED ? (r <= 4) : (r >= 5))) {
          val += 18;
        }
      } else if ((pt == PT_ADVISOR || pt == PT_ELEPHANT) && is_endgame) {
        val += 14;
      }

      if (side == SIDE_RED) red += val;
      else black += val;
    } else {
      int s = p <= 21 ? SIDE_RED : SIDE_BLACK;
      int pt = s == SIDE_RED ? p - 14 : p - 21;
      int sv = DARK_SLOT_VAL[pt];
      if (s == SIDE_RED && chk_red_exp) {
        if (is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_BLACK, 1)) {
          int def = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_RED, 1);
          sv -= (int)roundf((float)(def ? 95 : 185) / (float)ps->hidden_by_side[SIDE_RED]);
        }
      } else if (s == SIDE_BLACK && chk_blk_exp) {
        if (is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_RED, 1)) {
          int def = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_BLACK, 1);
          sv -= (int)roundf((float)(def ? 95 : 185) / (float)ps->hidden_by_side[SIDE_BLACK]);
        }
      } else if (chk_mix_red_snipe) {
        if (is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_BLACK, 0)) {
          int def = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_RED, 0);
          int denom_h = ps->hidden_total > 2 ? ps->hidden_total : 2;
          red -= (int)roundf((float)(def ? 65 : 145) / (float)denom_h);
        }
      } else if (chk_mix_blk_snipe) {
        if (is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_RED, 0)) {
          int def = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, sq, SIDE_BLACK, 0);
          int denom_h = ps->hidden_total > 2 ? ps->hidden_total : 2;
          black -= (int)roundf((float)(def ? 65 : 145) / (float)denom_h);
        }
      }
      if (s == SIDE_RED) { red += sv; red_dark_slots++; }
      else { black += sv; black_dark_slots++; }
    }
  }

  if (red_ch >= 2) red += 42;
  if (blk_ch >= 2) black += 42;
  if (red_ch >= 1 && (red_ho >= 1 || red_ca >= 1)) red += 16;
  if (blk_ch >= 1 && (blk_ho >= 1 || blk_ca >= 1)) black += 16;
  if (red_ho >= 1 && red_ca >= 1) red += 12;
  if (blk_ho >= 1 && blk_ca >= 1) black += 12;
  if (red_ae >= 2 && ps->red_king_sq >= 0) red += 14;
  if (blk_ae >= 2 && ps->black_king_sq >= 0) black += 14;

  if (ps->red_king_sq >= 0) red += eval_dynamic_king_safety(ps, SIDE_RED, ps->red_king_sq);
  if (ps->black_king_sq >= 0) black += eval_dynamic_king_safety(ps, SIDE_BLACK, ps->black_king_sq);

  if (ps->red_king_sq >= 0 && ps->black_king_sq >= 0 && (rkr == bkr || rkc == bkc)) {
    int step_r = rkr == bkr ? 0 : (bkr > rkr ? 1 : -1);
    int step_c = rkc == bkc ? 0 : (bkc > rkc ? 1 : -1);
    int r = rkr + step_r, c = rkc + step_c;
    int blocker_sq = -1, blockers = 0;
    while (r != bkr || c != bkc) {
      if (ps->board[r * 9 + c] != EMPTY) {
        blocker_sq = r * 9 + c;
        blockers++;
        if (blockers > 1) break;
      }
      r += step_r; c += step_c;
    }
    if (blockers == 1 && blocker_sq >= 0) {
      int8_t bp = ps->board[blocker_sq];
      if (is_revealed(bp)) {
        if (apparent_side(bp) == SIDE_RED) red -= 35;
        else black -= 35;
      }
    }
  }

  if (is_faction) {
    int r_hid = ps->hidden_by_side[SIDE_RED];
    if (r_hid > 0) {
      int r_rem = red_kh ? (r_hid > 1 ? r_hid - 1 : 0) : r_hid;
      if (r_rem > 0 && ps->red_nk_cnt > 0) {
        red += (int)roundf((float)(ps->red_nk_val * r_rem) / (float)ps->red_nk_cnt);
      }
      if (red_kh) {
        if (r_hid >= 10) red += 14;
        else if (r_hid <= 4) red -= (5 - r_hid) * 14;
      }
    }
    int b_hid = ps->hidden_by_side[SIDE_BLACK];
    if (b_hid > 0) {
      int b_rem = blk_kh ? (b_hid > 1 ? b_hid - 1 : 0) : b_hid;
      if (b_rem > 0 && ps->black_nk_cnt > 0) {
        black += (int)roundf((float)(ps->black_nk_val * b_rem) / (float)ps->black_nk_cnt);
      }
      if (blk_kh) {
        if (b_hid >= 10) black += 14;
        else if (b_hid <= 4) black -= (5 - b_hid) * 14;
      }
    }
  } else if (ps->hidden_total > 0 && ps->root_pool_total > 0) {
    float ratio = (float)ps->hidden_total / (float)ps->root_pool_total;
    red += (int)roundf((float)(ps->red_pool_val - ps->black_pool_val) * ratio * 0.32f);
    float pool_bias_per_flip = (float)(ps->red_pool_val - ps->black_pool_val) / (float)ps->root_pool_total;
    red += (int)roundf((float)(red_dark_slots - black_dark_slots) * pool_bias_per_flip * 0.04f);
  }
  if (ps->red_king_sq >= 0 && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, ps->red_king_sq, SIDE_BLACK, is_faction)) {
    red -= 95;
  }
  if (ps->black_king_sq >= 0 && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, ps->black_king_sq, SIDE_RED, is_faction)) {
    black -= 95;
  }

  int diff = red - black;
  return (ps->turn == SIDE_RED ? diff : -diff) + 14;
}

static inline int eval_pub(const PubSearch *ps) {
  if (ps->nnue && ps->nnue->enabled) {
    float nc = nnue_forward_from_acc(ps);
    float w = ps->nnue->blend_weight;
    if (w >= 0.9999f) {
      return (int)roundf(nc);
    }
    int hc = eval_handcrafted(ps);
    return (int)roundf(w * nc + (1.0f - w) * (float)hc);
  }
  return eval_handcrafted(ps);
}

static int would_enemy_piece_attack_king(const int8_t *board, int sq, int pt, int enemy_side, int own_ksq) {
  int sr = sq / 9, sc = sq % 9;
  int kr = own_ksq / 9, kc = own_ksq % 9;
  int dr = kr - sr, dc = kc - sc;
  int adr = abs(dr), adc = abs(dc);
  if (pt == PT_KING || pt == PT_CHARIOT) {
    if (dr != 0 && dc != 0) return 0;
    int sr_s = (dr > 0) - (dr < 0), sc_s = (dc > 0) - (dc < 0);
    int r = sr + sr_s, c = sc + sc_s;
    while (r != kr || c != kc) {
      if (board[r * 9 + c] != EMPTY) return 0;
      r += sr_s; c += sc_s;
    }
    return 1;
  } else if (pt == PT_CANNON) {
    if (dr != 0 && dc != 0) return 0;
    int sr_s = (dr > 0) - (dr < 0), sc_s = (dc > 0) - (dc < 0);
    int r = sr + sr_s, c = sc + sc_s, blk = 0;
    while (r != kr || c != kc) {
      if (board[r * 9 + c] != EMPTY && ++blk > 1) return 0;
      r += sr_s; c += sc_s;
    }
    return blk == 1;
  } else if (pt == PT_HORSE) {
    if (!((adr == 2 && adc == 1) || (adr == 1 && adc == 2))) return 0;
    int lr = adr == 2 ? sr + (dr > 0 ? 1 : -1) : sr;
    int lc = adc == 2 ? sc + (dc > 0 ? 1 : -1) : sc;
    return board[lr * 9 + lc] == EMPTY;
  } else if (pt == PT_ADVISOR) {
    return adr == 1 && adc == 1;
  } else if (pt == PT_ELEPHANT) {
    if (adr != 2 || adc != 2) return 0;
    return board[(sr + dr / 2) * 9 + (sc + dc / 2)] == EMPTY;
  } else if (pt == PT_SOLDIER) {
    int fwd = enemy_side == SIDE_RED ? -1 : 1;
    if (dr == fwd && dc == 0) return 1;
    int crossed = enemy_side == SIDE_RED ? (sr <= 4) : (sr >= 5);
    return crossed && dr == 0 && adc == 1;
  }
  return 0;
}

static inline float score_to_win_prob_c(int score) {
  if (score >= MATE_THRESHOLD) return 1.0f;
  if (score <= -MATE_THRESHOLD) return 0.0f;
  float s = score > 4500 ? 4500.0f : (score < -4500 ? -4500.0f : (float)score);
  return 1.0f / (1.0f + expf(-s / 420.0f));
}

static inline int win_prob_to_score_c(float prob) {
  if (prob >= 0.99999f) return MATE_SCORE - 200;
  if (prob <= 0.00001f) return -(MATE_SCORE - 200);
  float raw = 420.0f * logf(prob / (1.0f - prob));
  if (raw > 4500.0f) raw = 4500.0f;
  if (raw < -4500.0f) raw = -4500.0f;
  return (int)roundf(raw);
}

static inline int combine_risk(int cont_score, float p_win, float p_lose) {
  if (p_win >= 0.9999f) return MATE_SCORE - 50;
  if (p_lose >= 0.9999f) return -(MATE_SCORE - 50);
  if (p_win <= 0.0f && p_lose <= 0.0f) return cont_score;
  if (p_win <= 0.0f && cont_score <= -MATE_THRESHOLD) return cont_score;
  if (p_lose <= 0.0f && cont_score >= MATE_THRESHOLD) return cont_score;
  float stay = 1.0f - p_win - p_lose;
  if (stay < 0.0f) stay = 0.0f;
  float w_cont = score_to_win_prob_c(cont_score);
  float w_eff = p_win + stay * w_cont;
  return win_prob_to_score_c(w_eff);
}

static inline int invert_risk_bound(int target, float p_win, float p_lose) {
  if (p_win <= 0.0f && p_lose <= 0.0f) return target;
  if (p_win <= 0.0f && target <= -MATE_THRESHOLD) return target;
  if (p_lose <= 0.0f && target >= MATE_THRESHOLD) return target;
  float stay = 1.0f - p_win - p_lose;
  if (stay <= 1e-6f) return target > 0 ? INF : -INF;
  float w_t = score_to_win_prob_c(target);
  float w_need = (w_t - p_win) / stay;
  if (w_need >= 0.99999f) return INF;
  if (w_need <= 0.00001f) return -INF;
  return win_prob_to_score_c(w_need);
}

static inline int risk_child_alpha(int beta, int delta, float p_win, float p_lose) {
  if (p_win <= 0.0f && p_lose <= 0.0f) {
    int v = delta - beta;
    return v < -INF ? -INF : v;
  }
  int inv_b = invert_risk_bound(beta, p_win, p_lose);
  if (inv_b >= INF) return -INF;
  if (inv_b <= -INF) return INF;
  int v = delta - inv_b - 6;
  return v < -INF ? -INF : v;
}

static inline int risk_child_beta(int alpha, int delta, float p_win, float p_lose) {
  if (p_win <= 0.0f && p_lose <= 0.0f) {
    int v = delta - alpha;
    return v > INF ? INF : v;
  }
  int inv_a = invert_risk_bound(alpha, p_win, p_lose);
  if (inv_a <= -INF) return INF;
  if (inv_a >= INF) return -INF;
  int v = delta - inv_a + 6;
  return v > INF ? INF : v;
}

static void eval_dark_risk(
    const PubSearch *ps,
    int mover,
    int to_sq,
    int8_t moved,
    int8_t captured,
    float *out_pwin,
    float *out_plose,
    int *out_delta) {
  *out_pwin = 0.0f; *out_plose = 0.0f; *out_delta = 0;
  if (ps->root_pool_total <= 0) return;

  int enemy = 1 - mover;
  int own_off = mover * 7, en_off = enemy * 7;

  if (ps->is_faction) {
    float pw = 0.0f, pl = 0.0f, delta = 0.0f;
    if (is_dark(captured)) {
      int en_hid_before = ps->hidden_by_side[enemy] + 1;
      if (en_hid_before < 1) en_hid_before = 1;
      if (ps->pool_counts[en_off] > 0) {
        pw += fminf(1.0f, 1.0f / (float)en_hid_before);
      }
    }
    if (is_dark(moved)) {
      int own_hid_before = ps->hidden_by_side[mover] + 1;
      if (own_hid_before < 1) own_hid_before = 1;
      int own_kh = ps->pool_counts[own_off] > 0;
      int own_nk_cnt = mover == SIDE_RED ? ps->red_nk_cnt : ps->black_nk_cnt;
      float own_nk_avg = own_nk_cnt > 0
          ? ((float)(mover == SIDE_RED ? ps->red_nk_val : ps->black_nk_val) / (float)own_nk_cnt)
          : 0.0f;
      int en_ksq = enemy == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;
      int to_atk = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, to_sq, enemy, 1);
      int to_def = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, to_sq, mover, 1);

      float p_ok = own_kh ? fminf(1.0f, 1.0f / (float)own_hid_before) : 0.0f;
      if (p_ok > 0.0f) {
        int lose_k = to_atk || (en_ksq >= 0 && would_enemy_piece_attack_king(ps->board, to_sq, PT_KING, enemy, en_ksq));
        if (lose_k) {
          pl += p_ok * (1.0f - pw - pl);
        } else {
          int tr = to_sq / 9;
          int own_home_dist = mover == SIDE_RED ? (9 - tr) : tr;
          delta += p_ok * (float)(52 - own_home_dist * 18 + (to_def ? 22 : 0));
        }
      }

      float placeholder_val = (float)(ps->piece_val[PT_SOLDIER] + 10);
      int rem_nk_dropped = own_kh ? (own_hid_before >= 2 ? 1 : 0) : 1;
      delta += (float)rem_nk_dropped * own_nk_avg - placeholder_val;

      float p_nk = 1.0f - p_ok;
      if (p_nk < 0.0f) p_nk = 0.0f;
      if (to_atk && p_nk > 0.0f && own_nk_avg > 0.0f) {
        float ally_disc = to_def ? 0.78f : 0.44f;
        delta -= p_nk * own_nk_avg * (1.0f - ally_disc);
      }
      if (!to_atk) delta += 16.0f;
      else if (to_def) delta += 6.0f;
    }
    *out_pwin = fminf(1.0f, fmaxf(0.0f, pw));
    *out_plose = fminf(1.0f, fmaxf(0.0f, pl));
    *out_delta = (int)roundf(delta);
    return;
  }

  int denom = ps->hidden_total + (is_dark(moved) ? 1 : 0) + (is_dark(captured) ? 1 : 0);
  if (denom < 1) denom = 1;
  float scale = 1.0f / (float)ps->root_pool_total;
  float p_ok = fminf(1.0f, (float)ps->pool_counts[own_off] / (float)denom);
  float p_ek = fminf(1.0f, (float)ps->pool_counts[en_off] / (float)denom);
  int hk_val = ps->hidden_king_pool_val;

  float pw = 0.0f, pl = 0.0f, delta = 0.0f;
  if (is_dark(captured)) {
    pw += p_ek;
    pl += p_ok;
    int nk_den = ps->root_pool_total - ps->pool_counts[own_off] - ps->pool_counts[en_off];
    if (nk_den < 1) nk_den = 1;
    int o_sum = (mover == SIDE_RED ? ps->red_pool_val : ps->black_pool_val) - (ps->pool_counts[own_off] > 0 ? hk_val : 0);
    int e_sum = (enemy == SIDE_RED ? ps->red_pool_val : ps->black_pool_val) - (ps->pool_counts[en_off] > 0 ? hk_val : 0);
    delta += ((float)(e_sum - o_sum) / (float)nk_den) * 0.55f + (apparent_side(captured) == enemy ? 8.0f : -8.0f);
  }
  if (is_dark(moved)) {
    int own_ksq = mover == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;
    int en_ksq = enemy == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;
    int to_atk = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, to_sq, enemy, 0);
    int to_def = is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, to_sq, mover, 0);

    if (p_ok > 0.0f) {
      int lose_k = to_atk || (en_ksq >= 0 && would_enemy_piece_attack_king(ps->board, to_sq, PT_KING, enemy, en_ksq));
      if (lose_k) {
        pl += p_ok * (1.0f - pw - pl);
      } else {
        int tr = to_sq / 9;
        int own_home_dist = mover == SIDE_RED ? (9 - tr) : tr;
        delta += p_ok * (float)(46 - own_home_dist * 20 + (to_def ? 18 : 0));
      }
    }
    if (p_ek > 0.0f) {
      if (own_ksq >= 0 && would_enemy_piece_attack_king(ps->board, to_sq, PT_KING, enemy, own_ksq)) {
        pl += p_ek * (1.0f - pw - pl);
      } else if (to_def && !to_atk) {
        delta += p_ek * 95.0f;
      }
    }
    if (own_ksq >= 0) {
      float bprob = 0.0f;
      for (int pt = PT_ADVISOR; pt <= PT_SOLDIER; pt++) {
        int c = ps->pool_counts[en_off + pt - 1];
        if (c > 0 && would_enemy_piece_attack_king(ps->board, to_sq, pt, enemy, own_ksq)) {
          bprob += c * scale;
        }
      }
      if (bprob > 0.0f) pl += fminf(1.0f, bprob) * (1.0f - pw - pl);
    }
    float o_ev = (mover == SIDE_RED ? ps->red_pool_val : ps->black_pool_val) * scale;
    float e_ev = (enemy == SIDE_RED ? ps->red_pool_val : ps->black_pool_val) * scale;
    float b_disc = (to_def && !to_atk) ? 0.82f : (to_atk ? 1.18f : 1.0f);
    float a_disc = to_atk ? (to_def ? 0.72f : 0.42f) : 1.0f;
    float o_rat = (mover == SIDE_RED ? ps->red_pool_cnt : ps->black_pool_cnt) * scale;
    float e_rat = (enemy == SIDE_RED ? ps->red_pool_cnt : ps->black_pool_cnt) * scale;
    float placeholder_val = (float)(ps->piece_val[PT_SOLDIER] + 10);
    float info_b = (o_rat - e_rat) * 55.0f + ((to_def && !to_atk) ? 16.0f : (!to_atk ? 6.0f : 0.0f));
    delta += (o_ev * a_disc - e_ev * b_disc) * 0.85f + info_b - placeholder_val;
  }
  *out_pwin = fminf(1.0f, fmaxf(0.0f, pw));
  *out_plose = fminf(1.0f, fmaxf(0.0f, pl));
  *out_delta = (int)delta;
}

static inline void tt_store_entry(
    PubSearch *ps,
    int depth,
    int score,
    uint8_t flag,
    uint16_t best_move,
    int ply) {
  if (!ps->tt) return;
  TTEntry *e = &ps->tt[ps->hash & TT_MASK];
  if (e->flag != TT_EMPTY && e->gen == ps->tt_gen && e->key == ps->hash &&
      e->depth > depth && flag != TT_EXACT) {
    return;
  }
  int s = score;
  if (s > MATE_THRESHOLD) s += ply;
  else if (s < -MATE_THRESHOLD) s -= ply;
  e->key = ps->hash;
  e->depth = (int8_t)depth;
  e->score = (int16_t)s;
  e->flag = flag;
  e->best_move = best_move;
  e->gen = ps->tt_gen;
}

static int qsearch(PubSearch *ps, int alpha, int beta, int ply, int qd) {
  ps->nodes++;
  int side = ps->turn;
  int ksq = side == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;
  int in_chk = (ksq >= 0) && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, ksq, 1 - side, ps->is_faction);
  int sp = 0;
  if (!in_chk || qd <= 0 || ply >= MAX_PLY - 1) {
    sp = eval_pub(ps);
    if (!in_chk) {
      if (sp >= beta) return beta;
      if (sp > alpha) alpha = sp;
    }
    if (qd <= 0 || ply >= MAX_PLY - 1) return sp;
  }

  uint16_t moves[MAX_MOVES];
  int cnt = gen_legal_moves_raw(ps->board, side, ps->is_faction, ps->red_king_sq, ps->black_king_sq,
                                ps->palace_present, ps->palace_min_r, ps->palace_max_r,
                                ps->palace_min_c, ps->palace_max_c, moves, !in_chk);
  if (cnt == 0) return in_chk ? (-MATE_SCORE + ply) : sp;

  int best = in_chk ? -INF : sp;
  int enemy = 1 - side;
  int ok_hid = ps->pool_counts[side * 7] > 0;
  int ek_hid = ps->pool_counts[enemy * 7] > 0;

  int qscores[MAX_MOVES];
  for (int i = 0; i < cnt; i++) {
    int fsq = moves[i] >> 7, tsq = moves[i] & 0x7f;
    int8_t atk = ps->board[fsq], cap = ps->board[tsq];
    int qs = 0;
    if (cap != EMPTY) {
      if (is_revealed(cap)) qs = 100000 + MVV_VAL[move_type(cap)] * 10 - MVV_VAL[move_type(atk)];
      else if (ps->is_faction) {
        int dv = ps->faction_dark_nk_val[enemy] + (ek_hid ? (1200 / (ps->hidden_by_side[enemy] > 0 ? ps->hidden_by_side[enemy] : 1)) : 0);
        qs = 100000 + dv * 10 - MVV_VAL[move_type(atk)];
      }
      else qs = apparent_side(cap) != side ? 40000 : 5000;
    } else if (is_dark(atk)) {
      qs = 10000 + DARK_SLOT_VAL[move_type(atk)] * 50;
    }
    qscores[i] = qs;
  }

  for (int i = 0; i < cnt; i++) {
    int bi = i;
    for (int j = i + 1; j < cnt; j++) if (qscores[j] > qscores[bi]) bi = j;
    if (bi != i) {
      uint16_t tm = moves[i]; moves[i] = moves[bi]; moves[bi] = tm;
      int ts = qscores[i]; qscores[i] = qscores[bi]; qscores[bi] = ts;
    }
    int fsq = moves[i] >> 7, tsq = moves[i] & 0x7f;
    int8_t moved = ps->board[fsq], cap = ps->board[tsq];
    if (!in_chk && is_dark(cap)) {
      if (ps->is_faction) {
        int snipe_g = ek_hid ? (1200 / (ps->hidden_by_side[enemy] > 0 ? ps->hidden_by_side[enemy] : 1)) : 0;
        if (sp + ps->faction_dark_nk_val[enemy] + snipe_g + 220 < alpha) continue;
      } else if (ek_hid && !ok_hid) {
        if (qd <= 2 && ps->hidden_total > 6) continue;
        int snipe_g = 1100 / (ps->hidden_total > 0 ? ps->hidden_total : 1);
        if (sp + 140 + snipe_g + 220 < alpha) continue;
      } else {
        continue;
      }
    }
    if (!in_chk && is_revealed(cap) && sp + ps->piece_val[move_type(cap)] + 220 < alpha) continue;

    int prev_rk = ps->red_king_sq, prev_bk = ps->black_king_sq, prev_ht = ps->hidden_total;
    int prev_hr = ps->hidden_by_side[SIDE_RED], prev_hb = ps->hidden_by_side[SIDE_BLACK];
    int prev_acc = ps->acc_ply;
    uint64_t prev_hash = ps->hash;

    ps->hash ^= g_zobrist[moved][fsq];
    ps->board[fsq] = EMPTY;
    if (cap != EMPTY) {
      ps->hash ^= g_zobrist[cap][tsq];
      if (cap == rev_code(SIDE_RED, PT_KING)) ps->red_king_sq = -1;
      else if (cap == rev_code(SIDE_BLACK, PT_KING)) ps->black_king_sq = -1;
      if (is_dark(cap)) {
        if (ps->hidden_total > 0) ps->hidden_total--;
        int cs = apparent_side(cap);
        if (ps->hidden_by_side[cs] > 0) ps->hidden_by_side[cs]--;
      }
    }
    int8_t placed = moved;
    if (is_dark(moved)) {
      placed = rev_code(side, PT_SOLDIER);
      if (ps->hidden_total > 0) ps->hidden_total--;
      int ms = apparent_side(moved);
      if (ps->hidden_by_side[ms] > 0) ps->hidden_by_side[ms]--;
    } else if (moved == rev_code(SIDE_RED, PT_KING)) ps->red_king_sq = tsq;
    else if (moved == rev_code(SIDE_BLACK, PT_KING)) ps->black_king_sq = tsq;
    ps->board[tsq] = placed;
    ps->hash ^= g_zobrist[placed][tsq] ^ g_zobrist_side;
    ps->turn = enemy;

    int sc;
    if (cap == rev_code(enemy, PT_KING)) sc = MATE_SCORE - ply - 1;
    else {
      float pw = 0.0f, pl = 0.0f; int dlt = 0;
      if (is_dark(moved) || is_dark(cap)) eval_dark_risk(ps, side, tsq, moved, cap, &pw, &pl, &dlt);
      if (pw >= 0.9999f) sc = MATE_SCORE - ply - 1;
      else if (pl >= 0.9999f) sc = -(MATE_SCORE - ply - 1);
      else {
        push_nnue_acc_move(ps, fsq, tsq, moved, cap, placed);
        int has_r = (pw > 0.0f || pl > 0.0f);
        int ca = risk_child_alpha(beta, dlt, pw, pl);
        int cb = risk_child_beta(alpha, dlt, pw, pl);
        if (has_r && ca >= cb) {
          sc = ca >= INF ? combine_risk(-4000, pw, pl) : combine_risk(4000, pw, pl);
        } else {
          int raw = -qsearch(ps, ca, cb, ply + 1, qd - 1) + dlt;
          sc = has_r ? combine_risk(raw, pw, pl) : raw;
        }
      }
    }

    ps->board[fsq] = moved; ps->board[tsq] = cap;
    ps->red_king_sq = prev_rk; ps->black_king_sq = prev_bk;
    ps->hidden_total = prev_ht;
    ps->hidden_by_side[SIDE_RED] = prev_hr; ps->hidden_by_side[SIDE_BLACK] = prev_hb;
    ps->acc_ply = prev_acc;
    ps->hash = prev_hash; ps->turn = side;

    if (sc > best) best = sc;
    if (sc > alpha) alpha = sc;
    if (alpha >= beta) return beta;
  }
  return best;
}

static int ab_search(PubSearch *ps, int depth, int alpha, int beta, int ply, int allow_null) {
  ps->nodes++;
  int side = ps->turn, enemy = 1 - side;
  int ksq = side == SIDE_RED ? ps->red_king_sq : ps->black_king_sq;
  int in_chk = (ksq >= 0) && is_square_attacked(ps->board, ps->palace_present, ps->palace_min_r, ps->palace_max_r, ps->palace_min_c, ps->palace_max_c, ksq, enemy, ps->is_faction);
  if (in_chk && depth < 1 && ply < MAX_PLY - 4) depth = 1;
  if (depth <= 0 || ply >= MAX_PLY - 2) {
    return qsearch(ps, alpha, beta, ply, 4);
  }

  int is_pv = (beta - alpha) > 1;
  int orig_alpha = alpha;
  uint16_t tt_move = 0;

  if (ps->tt) {
    const TTEntry *e = &ps->tt[ps->hash & TT_MASK];
    if (e->flag != TT_EMPTY && e->key == ps->hash) {
      tt_move = e->best_move;
      if (!is_pv && e->depth >= depth) {
        int sc = (int)e->score;
        if (sc > MATE_THRESHOLD) sc -= ply;
        else if (sc < -MATE_THRESHOLD) sc += ply;
        if (e->flag == TT_EXACT) return sc;
        if (e->flag == TT_LOWER && sc >= beta) return sc;
        if (e->flag == TT_UPPER && sc <= alpha) return sc;
      }
    }
  }

  /* Reverse Futility Pruning */
  if (!is_pv && !in_chk && depth <= 2 && abs(beta) < MATE_THRESHOLD) {
    int st_eval = eval_pub(ps);
    int rfp_margin = 115 * depth;
    if (st_eval - rfp_margin >= beta) {
      return st_eval - rfp_margin;
    }
  }

  /* Null-Move Pruning */
  int nmp_lim = ps->is_faction ? 24 : 20;
  if (allow_null && !is_pv && !in_chk && depth >= 3 && ps->hidden_total <= nmp_lim) {
    int own_non_king = 0;
    for (int sq = 0; sq < BOARD_SIZE; sq++) {
      int8_t p = ps->board[sq];
      if (p != EMPTY && apparent_side(p) == side && move_type(p) != PT_KING) {
        own_non_king++;
        if (own_non_king >= 3) break;
      }
    }
    if (own_non_king >= 3) {
      uint64_t prev_hash = ps->hash;
      ps->turn = enemy;
      ps->hash ^= g_zobrist_side;
      int R = depth >= 6 ? 3 : 2;
      int null_sc = -ab_search(ps, depth - 1 - R, -beta, -beta + 1, ply + 1, 0);
      ps->turn = side;
      ps->hash = prev_hash;
      if (null_sc >= beta && null_sc < MATE_THRESHOLD) {
        return beta;
      }
    }
  }

  uint16_t moves[MAX_MOVES];
  int cnt = gen_legal_moves_raw(ps->board, side, ps->is_faction, ps->red_king_sq, ps->black_king_sq,
                                ps->palace_present, ps->palace_min_r, ps->palace_max_r,
                                ps->palace_min_c, ps->palace_max_c, moves, 0);
  if (cnt == 0) return -MATE_SCORE + ply;

  uint16_t k1 = ps->killers[ply][0];
  uint16_t k2 = ps->killers[ply][1];
  int ek_hid = ps->pool_counts[enemy * 7] > 0;
  int mscores[MAX_MOVES];
  for (int i = 0; i < cnt; i++) {
    uint16_t mv = moves[i];
    if (mv == tt_move) {
      mscores[i] = 2000000;
      continue;
    }
    int fsq = mv >> 7, tsq = mv & 0x7f;
    int8_t atk = ps->board[fsq], cap = ps->board[tsq];
    int s = 0;
    if (cap != EMPTY) {
      if (is_revealed(cap)) s = 100000 + MVV_VAL[move_type(cap)] * 10 - MVV_VAL[move_type(atk)];
      else if (ps->is_faction) {
        int dv = ps->faction_dark_nk_val[enemy] + (ek_hid ? (1200 / (ps->hidden_by_side[enemy] > 0 ? ps->hidden_by_side[enemy] : 1)) : 0);
        s = 100000 + dv * 10 - MVV_VAL[move_type(atk)];
      }
      else s = apparent_side(cap) != side ? 40000 : 5000;
    } else if (mv == k1) {
      s = 30000;
    } else if (mv == k2) {
      s = 28000;
    } else if (is_dark(atk)) {
      s = 10000 + DARK_SLOT_VAL[move_type(atk)] * 50;
    }
    mscores[i] = s;
  }

  int best = -INF;
  uint16_t best_mv = 0;
  for (int i = 0; i < cnt; i++) {
    int bi = i;
    for (int j = i + 1; j < cnt; j++) if (mscores[j] > mscores[bi]) bi = j;
    if (bi != i) {
      uint16_t tm = moves[i]; moves[i] = moves[bi]; moves[bi] = tm;
      int ts = mscores[i]; mscores[i] = mscores[bi]; mscores[bi] = ts;
    }

    uint16_t mv = moves[i];
    int fsq = mv >> 7, tsq = mv & 0x7f;
    int8_t moved = ps->board[fsq], cap = ps->board[tsq];
    int prev_rk = ps->red_king_sq, prev_bk = ps->black_king_sq, prev_ht = ps->hidden_total;
    int prev_hr = ps->hidden_by_side[SIDE_RED], prev_hb = ps->hidden_by_side[SIDE_BLACK];
    int prev_acc = ps->acc_ply;
    uint64_t prev_hash = ps->hash;

    ps->hash ^= g_zobrist[moved][fsq];
    ps->board[fsq] = EMPTY;
    if (cap != EMPTY) {
      ps->hash ^= g_zobrist[cap][tsq];
      if (cap == rev_code(SIDE_RED, PT_KING)) ps->red_king_sq = -1;
      else if (cap == rev_code(SIDE_BLACK, PT_KING)) ps->black_king_sq = -1;
      if (is_dark(cap)) {
        if (ps->hidden_total > 0) ps->hidden_total--;
        int cs = apparent_side(cap);
        if (ps->hidden_by_side[cs] > 0) ps->hidden_by_side[cs]--;
      }
    }
    int8_t placed = moved;
    if (is_dark(moved)) {
      placed = rev_code(side, PT_SOLDIER);
      if (ps->hidden_total > 0) ps->hidden_total--;
      int ms = apparent_side(moved);
      if (ps->hidden_by_side[ms] > 0) ps->hidden_by_side[ms]--;
    } else if (moved == rev_code(SIDE_RED, PT_KING)) ps->red_king_sq = tsq;
    else if (moved == rev_code(SIDE_BLACK, PT_KING)) ps->black_king_sq = tsq;
    ps->board[tsq] = placed;
    ps->hash ^= g_zobrist[placed][tsq] ^ g_zobrist_side;
    ps->turn = enemy;

    int sc;
    if (cap == rev_code(enemy, PT_KING)) sc = MATE_SCORE - ply - 1;
    else {
      float pw = 0.0f, pl = 0.0f; int dlt = 0;
      if (is_dark(moved) || is_dark(cap)) eval_dark_risk(ps, side, tsq, moved, cap, &pw, &pl, &dlt);
      if (pw >= 0.9999f) sc = MATE_SCORE - ply - 1;
      else if (pl >= 0.9999f) sc = -(MATE_SCORE - ply - 1);
      else {
        push_nnue_acc_move(ps, fsq, tsq, moved, cap, placed);
        float rm_f = pw + pl;
        int has_r = rm_f > 0.0f;
        int ca = risk_child_alpha(beta, dlt, pw, pl);
        int cb = risk_child_beta(alpha, dlt, pw, pl);
        if (has_r && ca >= cb) {
          sc = ca >= INF ? combine_risk(-4000, pw, pl) : combine_risk(4000, pw, pl);
        } else if (i == 0 || rm_f >= 0.15f) {
          int raw = -ab_search(ps, depth - 1, ca, cb, ply + 1, 1) + dlt;
          sc = has_r ? combine_risk(raw, pw, pl) : raw;
        } else {
          int red_d = (depth >= 3 && i >= 4 && cap == EMPTY) ? (i >= 12 && depth >= 5 ? 2 : 1) : 0;
          int zwa = risk_child_alpha(alpha + 1, dlt, pw, pl);
          int zwb = risk_child_beta(alpha, dlt, pw, pl);
          if (zwa >= zwb) { zwa = ca; zwb = cb; }
          int raw = -ab_search(ps, depth - 1 - red_d, zwa, zwb, ply + 1, 1) + dlt;
          sc = has_r ? combine_risk(raw, pw, pl) : raw;
          if (red_d > 0 && sc > alpha) {
            raw = -ab_search(ps, depth - 1, zwa, zwb, ply + 1, 1) + dlt;
            sc = has_r ? combine_risk(raw, pw, pl) : raw;
          }
          if (sc > alpha && sc < beta) {
            raw = -ab_search(ps, depth - 1, ca, cb, ply + 1, 1) + dlt;
            sc = has_r ? combine_risk(raw, pw, pl) : raw;
          }
        }
      }
    }

    ps->board[fsq] = moved; ps->board[tsq] = cap;
    ps->red_king_sq = prev_rk; ps->black_king_sq = prev_bk;
    ps->hidden_total = prev_ht;
    ps->hidden_by_side[SIDE_RED] = prev_hr; ps->hidden_by_side[SIDE_BLACK] = prev_hb;
    ps->acc_ply = prev_acc;
    ps->hash = prev_hash; ps->turn = side;

    if (sc > best) {
      best = sc;
      best_mv = mv;
    }
    if (sc > alpha) {
      alpha = sc;
      if (alpha >= beta) {
        if (cap == EMPTY && ps->killers[ply][0] != mv) {
          ps->killers[ply][1] = ps->killers[ply][0];
          ps->killers[ply][0] = mv;
        }
        break;
      }
    }
  }

  uint8_t flag = best <= orig_alpha ? TT_UPPER : (best >= beta ? TT_LOWER : TT_EXACT);
  tt_store_entry(ps, depth, best, flag, best_mv, ply);
  return best;
}

static uint64_t hash_pub_board(const int8_t *board, int turn, int is_faction) {
  uint64_t h = (turn == SIDE_BLACK ? g_zobrist_side : 0) ^ (is_faction ? g_zobrist_faction : 0);
  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    int8_t p = board[sq];
    if (p != EMPTY) h ^= g_zobrist[p][sq];
  }
  return h;
}

static void build_pub_from_real(
    const RealGame *g,
    PubSearch *ps,
    const NnueModel *nnue,
    TTEntry *tt,
    uint8_t tt_gen) {
  memset(ps, 0, sizeof(PubSearch));
  memcpy(ps->board, g->pub_board, BOARD_SIZE);
  ps->turn = g->turn;
  ps->is_faction = g->is_faction;
  ps->red_king_sq = g->red_king_sq;
  ps->black_king_sq = g->black_king_sq;
  for (int s = 0; s < 2; s++) {
    ps->palace_present[s] = g->palace_present[s];
    ps->palace_min_r[s] = g->palace_min_r[s];
    ps->palace_max_r[s] = g->palace_max_r[s];
    ps->palace_min_c[s] = g->palace_min_c[s];
    ps->palace_max_c[s] = g->palace_max_c[s];
  }
  if (nnue && nnue->enabled && nnue->has_piece_values) {
    for (int i = 0; i < 8; i++) ps->piece_val[i] = nnue->piece_values[i];
    ps->hidden_king_pool_val = nnue->piece_values[PT_KING];
  } else {
    for (int i = 0; i < 8; i++) ps->piece_val[i] = PIECE_VAL[i];
    ps->hidden_king_pool_val = 360;
  }
  ps->nnue = nnue;
  ps->tt = tt;
  ps->tt_gen = tt_gen;
  ps->hash = hash_pub_board(ps->board, ps->turn, ps->is_faction);

  /* 公平汇总暗子池（不绑定坐标） */
  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    if (is_dark(g->pub_board[sq])) {
      int slot_s = apparent_side(g->pub_board[sq]);
      ps->hidden_by_side[slot_s]++;
      int8_t tc = g->true_code[sq];
      int owner = tc <= 7 ? SIDE_RED : SIDE_BLACK;
      int pt = owner == SIDE_RED ? tc : tc - 7;
      ps->pool_counts[owner * 7 + (pt - 1)]++;
      ps->root_pool_total++;
      int v = pt == PT_KING ? ps->hidden_king_pool_val : ps->piece_val[pt];
      if (owner == SIDE_RED) {
        ps->red_pool_cnt++; ps->red_pool_val += v;
        if (pt != PT_KING) { ps->red_nk_cnt++; ps->red_nk_val += ps->piece_val[pt]; }
      } else {
        ps->black_pool_cnt++; ps->black_pool_val += v;
        if (pt != PT_KING) { ps->black_nk_cnt++; ps->black_nk_val += ps->piece_val[pt]; }
      }
    }
  }
  ps->hidden_total = ps->root_pool_total;
  ps->faction_dark_nk_val[SIDE_RED] = ps->red_nk_cnt > 0 ? (ps->red_nk_val / ps->red_nk_cnt) : 260;
  ps->faction_dark_nk_val[SIDE_BLACK] = ps->black_nk_cnt > 0 ? (ps->black_nk_val / ps->black_nk_cnt) : 260;
  if (nnue && nnue->enabled) {
    refresh_nnue_acc(ps, 0);
    ps->acc_ply = 0;
  }
}

static uint16_t choose_search_move(
    const RealGame *g,
    const NnueModel *nnue,
    TTEntry *tt,
    uint8_t tt_gen,
    int depth,
    int noise_cp,
    uint64_t *rng,
    int *out_best_score,
    uint16_t *out_best_mv) {
  PubSearch ps;
  build_pub_from_real(g, &ps, nnue, tt, tt_gen);
  int side = ps.turn, enemy = 1 - side;

  uint16_t moves[MAX_MOVES];
  int cnt = gen_legal_moves_raw(ps.board, side, ps.is_faction, ps.red_king_sq, ps.black_king_sq,
                                ps.palace_present, ps.palace_min_r, ps.palace_max_r,
                                ps.palace_min_c, ps.palace_max_c, moves, 0);
  if (cnt == 0) {
    *out_best_score = -MATE_SCORE;
    if (out_best_mv) *out_best_mv = 0;
    return 0;
  }

  int8_t ek = rev_code(enemy, PT_KING);
  for (int i = 0; i < cnt; i++) {
    if (ps.board[moves[i] & 0x7f] == ek) {
      *out_best_score = MATE_SCORE;
      if (out_best_mv) *out_best_mv = moves[i];
      return moves[i];
    }
  }
  int enemy_dark_pool_total = ps.is_faction
      ? (enemy == SIDE_RED ? ps.red_pool_cnt : ps.black_pool_cnt)
      : ps.root_pool_total;
  if (enemy_dark_pool_total == 1 && ps.pool_counts[enemy * 7] == 1) {
    for (int i = 0; i < cnt; i++) {
      int8_t tcode = ps.board[moves[i] & 0x7f];
      if (is_dark(tcode) && (!ps.is_faction || apparent_side(tcode) == enemy)) {
        *out_best_score = MATE_SCORE;
        if (out_best_mv) *out_best_mv = moves[i];
        return moves[i];
      }
    }
  }

  int ek_hid = ps.pool_counts[enemy * 7] > 0;
  int mscores[MAX_MOVES];
  for (int i = 0; i < cnt; i++) {
    int fsq = moves[i] >> 7, tsq = moves[i] & 0x7f;
    int8_t atk = ps.board[fsq], cap = ps.board[tsq];
    int s = 0;
    if (cap != EMPTY) {
      if (is_revealed(cap)) s = 100000 + MVV_VAL[move_type(cap)] * 10 - MVV_VAL[move_type(atk)];
      else if (ps.is_faction) {
        int dv = ps.faction_dark_nk_val[enemy] + (ek_hid ? (1200 / (ps.hidden_by_side[enemy] > 0 ? ps.hidden_by_side[enemy] : 1)) : 0);
        s = 100000 + dv * 10 - MVV_VAL[move_type(atk)];
      }
      else s = apparent_side(cap) != side ? 40000 : 5000;
    } else if (is_dark(atk)) {
      s = 10000 + DARK_SLOT_VAL[move_type(atk)] * 50;
    }
    mscores[i] = s;
  }

  int best_sc = -INF;
  uint16_t best_exact_mv = moves[0];
  int best_noisy = -INF;
  uint16_t best_mv = moves[0];

  for (int i = 0; i < cnt; i++) {
    int bi = i;
    for (int j = i + 1; j < cnt; j++) if (mscores[j] > mscores[bi]) bi = j;
    if (bi != i) {
      uint16_t tm = moves[i]; moves[i] = moves[bi]; moves[bi] = tm;
      int ts = mscores[i]; mscores[i] = mscores[bi]; mscores[bi] = ts;
    }

    uint16_t mv = moves[i];
    int fsq = mv >> 7, tsq = mv & 0x7f;
    int8_t moved = ps.board[fsq], cap = ps.board[tsq];
    int prev_rk = ps.red_king_sq, prev_bk = ps.black_king_sq, prev_ht = ps.hidden_total;
    int prev_hr = ps.hidden_by_side[SIDE_RED], prev_hb = ps.hidden_by_side[SIDE_BLACK];
    int prev_acc = ps.acc_ply;
    uint64_t prev_hash = ps.hash;

    ps.hash ^= g_zobrist[moved][fsq];
    ps.board[fsq] = EMPTY;
    if (cap != EMPTY) {
      ps.hash ^= g_zobrist[cap][tsq];
      if (cap == rev_code(SIDE_RED, PT_KING)) ps.red_king_sq = -1;
      else if (cap == rev_code(SIDE_BLACK, PT_KING)) ps.black_king_sq = -1;
      if (is_dark(cap)) {
        if (ps.hidden_total > 0) ps.hidden_total--;
        int cs = apparent_side(cap);
        if (ps.hidden_by_side[cs] > 0) ps.hidden_by_side[cs]--;
      }
    }
    int8_t placed = moved;
    if (is_dark(moved)) {
      placed = rev_code(side, PT_SOLDIER);
      if (ps.hidden_total > 0) ps.hidden_total--;
      int ms = apparent_side(moved);
      if (ps.hidden_by_side[ms] > 0) ps.hidden_by_side[ms]--;
    } else if (moved == rev_code(SIDE_RED, PT_KING)) ps.red_king_sq = tsq;
    else if (moved == rev_code(SIDE_BLACK, PT_KING)) ps.black_king_sq = tsq;
    ps.board[tsq] = placed;
    ps.hash ^= g_zobrist[placed][tsq] ^ g_zobrist_side;
    ps.turn = enemy;

    int sc;
    int failed_low = 0;
    if (cap == rev_code(enemy, PT_KING)) {
      sc = MATE_SCORE - 1;
    } else {
      float pw = 0.0f, pl = 0.0f; int dlt = 0;
      if (is_dark(moved) || is_dark(cap)) eval_dark_risk(&ps, side, tsq, moved, cap, &pw, &pl, &dlt);
      if (pw >= 0.9999f) sc = MATE_SCORE - 1;
      else if (pl >= 0.9999f) sc = -(MATE_SCORE - 1);
      else {
        push_nnue_acc_move(&ps, fsq, tsq, moved, cap, placed);
        int floor_alpha = (i == 0 || best_sc <= -MATE_THRESHOLD)
                              ? -INF
                              : (noise_cp > 0 ? best_sc - 2 * noise_cp - 24 : best_sc);
        float rm_f = pw + pl;
        int has_r = rm_f > 0.0f;
        int cb = floor_alpha > -INF ? risk_child_beta(floor_alpha, dlt, pw, pl) : INF;
        if (has_r && cb <= -INF) {
          sc = combine_risk(4000, pw, pl);
          if (sc <= floor_alpha) failed_low = 1;
        } else {
          int raw = -ab_search(&ps, depth - 1, -INF, cb, 1, 1) + dlt;
          sc = has_r ? combine_risk(raw, pw, pl) : raw;
          if (cb < INF && sc <= floor_alpha) failed_low = 1;
        }
      }

      if (!failed_low && is_revealed(moved) && cap == EMPTY && g->move_count < 258) {
        uint64_t nh = hash_pub_board(ps.board, enemy, ps.is_faction);
        int occ = 0;
        for (int hi = g->last_progress_ply; hi <= g->move_count; hi++) {
          if (g->pub_hashes[hi] == nh) occ++;
        }
        if (occ >= 2) {
          sc = best_sc > 150 ? -40 : 0;
        } else if (occ == 1) {
          int en_ksq = enemy == SIDE_RED ? ps.red_king_sq : ps.black_king_sq;
          if (en_ksq >= 0 && is_square_attacked(ps.board, ps.palace_present, ps.palace_min_r, ps.palace_max_r, ps.palace_min_c, ps.palace_max_c, en_ksq, side, ps.is_faction)) {
            sc -= 120;
          }
        }
      }
    }

    ps.board[fsq] = moved; ps.board[tsq] = cap;
    ps.red_king_sq = prev_rk; ps.black_king_sq = prev_bk;
    ps.hidden_total = prev_ht;
    ps.hidden_by_side[SIDE_RED] = prev_hr; ps.hidden_by_side[SIDE_BLACK] = prev_hb;
    ps.acc_ply = prev_acc;
    ps.hash = prev_hash; ps.turn = side;

    if (!failed_low || i == 0) {
      if (sc > best_sc) {
        best_sc = sc;
        best_exact_mv = mv;
      }
      int noisy = sc;
      if (noise_cp > 0 && sc < MATE_THRESHOLD && sc > -MATE_THRESHOLD) {
        int n = (int)(next_rng(rng) % (uint64_t)(2 * noise_cp + 1)) - noise_cp;
        noisy += n;
      }
      if (noisy > best_noisy) {
        best_noisy = noisy;
        best_mv = mv;
      }
    }
  }
  *out_best_score = best_sc;
  if (out_best_mv) *out_best_mv = best_exact_mv;
  return best_mv;
}

/* ============================================================================
 * 真实规则裁判（100% 对齐 rules.ts：翻子、动态九宫、反水自曝、盲狙、三次重复、120步限着）
 * ============================================================================ */

static uint64_t hash_real_game(const RealGame *g) {
  uint64_t h = (g->turn == SIDE_BLACK ? g_zobrist_side : 0) ^ (g->is_faction ? g_zobrist_faction : 0);
  for (int sq = 0; sq < BOARD_SIZE; sq++) {
    int8_t p = g->pub_board[sq];
    if (p != EMPTY) {
      h ^= g_zobrist[p][sq];
      if (is_dark(p)) h ^= g_zobrist[g->true_code[sq]][sq] * 0x9e3779b97f4a7c15ULL;
    }
  }
  return h;
}

static void init_real_game(RealGame *g, uint64_t seed, int is_faction) {
  init_zobrist();
  memset(g, 0, sizeof(RealGame));
  g->turn = SIDE_RED;
  g->is_faction = is_faction ? 1 : 0;
  g->red_king_sq = -1;
  g->black_king_sq = -1;
  g->winner = -1;

  uint64_t rng = seed ? seed : 1ULL;
  if (g->is_faction) {
    /* 阵营分洗：红黑各自洗自己的 16 枚棋子（INITIAL_SLOTS[0..15]=黑，[16..31]=红） */
    int8_t black_pool[16], red_pool[16];
    for (int i = 0; i < 16; i++) {
      black_pool[i] = rev_code(INITIAL_SLOTS[i].slot_side, INITIAL_SLOTS[i].slot_type);
      red_pool[i] = rev_code(INITIAL_SLOTS[16 + i].slot_side, INITIAL_SLOTS[16 + i].slot_type);
    }
    for (int i = 15; i > 0; i--) {
      int j = (int)(next_rng(&rng) % (uint64_t)(i + 1));
      int8_t tmp = black_pool[i]; black_pool[i] = black_pool[j]; black_pool[j] = tmp;
    }
    for (int i = 15; i > 0; i--) {
      int j = (int)(next_rng(&rng) % (uint64_t)(i + 1));
      int8_t tmp = red_pool[i]; red_pool[i] = red_pool[j]; red_pool[j] = tmp;
    }
    for (int i = 0; i < 16; i++) {
      int bsq = INITIAL_SLOTS[i].row * 9 + INITIAL_SLOTS[i].col;
      g->pub_board[bsq] = dark_code(INITIAL_SLOTS[i].slot_side, INITIAL_SLOTS[i].slot_type);
      g->true_code[bsq] = black_pool[i];
      int rsq = INITIAL_SLOTS[16 + i].row * 9 + INITIAL_SLOTS[16 + i].col;
      g->pub_board[rsq] = dark_code(INITIAL_SLOTS[16 + i].slot_side, INITIAL_SLOTS[16 + i].slot_type);
      g->true_code[rsq] = red_pool[i];
    }
  } else {
    int8_t pool[32];
    for (int i = 0; i < 32; i++) {
      pool[i] = rev_code(INITIAL_SLOTS[i].slot_side, INITIAL_SLOTS[i].slot_type);
    }
    for (int i = 31; i > 0; i--) {
      int j = (int)(next_rng(&rng) % (uint64_t)(i + 1));
      int8_t tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
    }
    for (int i = 0; i < 32; i++) {
      int sq = INITIAL_SLOTS[i].row * 9 + INITIAL_SLOTS[i].col;
      g->pub_board[sq] = dark_code(INITIAL_SLOTS[i].slot_side, INITIAL_SLOTS[i].slot_type);
      g->true_code[sq] = pool[i];
    }
  }
  g->pos_hashes[0] = hash_real_game(g);
  g->pub_hashes[0] = hash_pub_board(g->pub_board, g->turn, g->is_faction);
}

static void apply_real_move(RealGame *g, uint16_t mv) {
  if (g->winner >= 0 || g->draw) return;
  int fsq = mv >> 7, tsq = mv & 0x7f;
  int mover = g->turn, next_turn = 1 - mover;

  int8_t pub_src = g->pub_board[fsq];
  int8_t pub_dst = g->pub_board[tsq];
  int was_dark = is_dark(pub_src);
  int dst_was_dark = is_dark(pub_dst);
  int8_t real_src = was_dark ? g->true_code[fsq] : pub_src;
  int8_t real_dst = pub_dst == EMPTY ? EMPTY : (dst_was_dark ? g->true_code[tsq] : pub_dst);

  g->pub_board[fsq] = EMPTY;
  g->true_code[fsq] = EMPTY;
  g->pub_board[tsq] = real_src;
  g->true_code[tsq] = real_src;

  int src_owner = real_src <= 7 ? SIDE_RED : SIDE_BLACK;
  int src_pt = src_owner == SIDE_RED ? real_src : real_src - 7;

  if (src_pt == PT_KING) {
    if (src_owner == SIDE_RED) g->red_king_sq = tsq;
    else g->black_king_sq = tsq;
    if (was_dark && !g->palace_present[src_owner]) {
      int r = tsq / 9, c = tsq % 9;
      int min_r = r - 1; if (min_r < 0) min_r = 0; if (min_r > 7) min_r = 7;
      int min_c = c - 1; if (min_c < 0) min_c = 0; if (min_c > 6) min_c = 6;
      g->palace_present[src_owner] = 1;
      g->palace_min_r[src_owner] = min_r; g->palace_max_r[src_owner] = min_r + 2;
      g->palace_min_c[src_owner] = min_c; g->palace_max_c[src_owner] = min_c + 2;
    }
  }

  /* 吃将 / 盲狙 / 误杀己将 */
  if (real_dst != EMPTY) {
    int dst_owner = real_dst <= 7 ? SIDE_RED : SIDE_BLACK;
    int dst_pt = dst_owner == SIDE_RED ? real_dst : real_dst - 7;
    if (dst_pt == PT_KING) {
      if (dst_owner == SIDE_RED) g->red_king_sq = -1;
      else g->black_king_sq = -1;
      g->winner = (dst_owner != mover) ? mover : next_turn;
    }
  }

  g->turn = next_turn;
  g->move_count++;
  if (was_dark || pub_dst != EMPTY) g->last_progress_ply = g->move_count;

  int mover_in_chk = 0, next_in_chk = 0;
  int m_ksq = mover == SIDE_RED ? g->red_king_sq : g->black_king_sq;
  int n_ksq = next_turn == SIDE_RED ? g->red_king_sq : g->black_king_sq;
  if (m_ksq >= 0) mover_in_chk = is_square_attacked(g->pub_board, g->palace_present, g->palace_min_r, g->palace_max_r, g->palace_min_c, g->palace_max_c, m_ksq, next_turn, g->is_faction);
  if (n_ksq >= 0) next_in_chk = is_square_attacked(g->pub_board, g->palace_present, g->palace_min_r, g->palace_max_r, g->palace_min_c, g->palace_max_c, n_ksq, mover, g->is_faction);

  /* 反水自曝无解 / 一步斩首 / 绝杀 / 困毙 */
  uint16_t tmp_moves[MAX_MOVES];
  if (g->winner < 0 && mover_in_chk) {
    int mcnt = gen_legal_moves_raw(g->pub_board, mover, g->is_faction, g->red_king_sq, g->black_king_sq,
                                   g->palace_present, g->palace_min_r, g->palace_max_r,
                                   g->palace_min_c, g->palace_max_c, tmp_moves, 0);
    if (mcnt == 0) g->winner = next_turn;
  }
  if (g->winner < 0) {
    int ncnt = gen_legal_moves_raw(g->pub_board, next_turn, g->is_faction, g->red_king_sq, g->black_king_sq,
                                   g->palace_present, g->palace_min_r, g->palace_max_r,
                                   g->palace_min_c, g->palace_max_c, tmp_moves, 0);
    int8_t mover_king = rev_code(mover, PT_KING);
    for (int i = 0; i < ncnt; i++) {
      if (g->pub_board[tmp_moves[i] & 0x7f] == mover_king) {
        g->winner = next_turn;
        break;
      }
    }
    if (g->winner < 0 && ncnt == 0) {
      g->winner = mover;
    }
  }

  /* 重复局面 & 长将判负 & 120 步自然限着 */
  if (g->winner < 0 && g->move_count < 258) {
    uint64_t h = hash_real_game(g);
    g->pos_hashes[g->move_count] = h;
    g->pub_hashes[g->move_count] = hash_pub_board(g->pub_board, g->turn, g->is_faction);
    g->hist_mover[g->move_count] = (uint8_t)mover;
    g->hist_check[g->move_count] = (uint8_t)next_in_chk;

    int first = -1, occ = 0;
    for (int i = g->last_progress_ply; i <= g->move_count; i++) {
      if (g->pos_hashes[i] == h) {
        if (first < 0) first = i;
        occ++;
      }
    }
    if (occ >= 3 && first >= 0) {
      int r_cnt = 0, r_all = 1, b_cnt = 0, b_all = 1;
      for (int i = first + 1; i <= g->move_count; i++) {
        if (g->hist_mover[i] == SIDE_RED) { r_cnt++; if (!g->hist_check[i]) r_all = 0; }
        else { b_cnt++; if (!g->hist_check[i]) b_all = 0; }
      }
      int r_pc = r_cnt > 0 && r_all;
      int b_pc = b_cnt > 0 && b_all;
      if (r_pc && b_pc) g->draw = 1;
      else if (r_pc) { if (mover == SIDE_RED) g->winner = SIDE_BLACK; }
      else if (b_pc) { if (mover == SIDE_BLACK) g->winner = SIDE_RED; }
      else g->draw = 1;
    } else if (g->move_count - g->last_progress_ply >= 120) {
      g->draw = 1;
    }
  } else if (g->winner < 0 && g->move_count >= 240) {
    g->draw = 1;
  }
}

/* ============================================================================
 * 导出给 Python (ctypes) 的并行自对弈数据生成 & 双盲配对竞技场接口
 * ============================================================================ */

JIEQI_API int generate_selfplay_batch(
    int num_games,
    uint64_t base_seed,
    int search_depth,
    int model_slot,
    int noise_cp,
    int game_id_offset,
    int max_samples,
    uint16_t *out_sparse,
    float *out_dense,
    float *out_score,
    float *out_result,
    int32_t *out_game_id) {
  init_zobrist();
  const NnueModel *nnue = (model_slot >= 0 && model_slot <= 1 && g_models[model_slot].enabled)
                              ? &g_models[model_slot]
                              : NULL;
  int total_written = 0;

  #pragma omp parallel
  {
    TTEntry *thread_tt = (TTEntry *)calloc(TT_SIZE, sizeof(TTEntry));
    uint8_t tt_gen = 1;

    #pragma omp for schedule(dynamic, 4)
    for (int gi = 0; gi < num_games; gi++) {
      uint64_t seed = base_seed + (uint64_t)gi * 2654435761ULL + 17ULL;
      uint64_t rng = seed ^ 0x5bf03635a5a5a5a5ULL;
      RealGame g;
      init_real_game(&g, seed, g_is_faction);

      uint16_t g_sparse[200][MAX_ACTIVE_SPARSE];
      float g_dense[200][NNUE_DENSE_DIM];
      float g_score[200];
      int g_stm[200];
      int g_cnt = 0;

      while (g.winner < 0 && !g.draw && g.move_count < 220) {
        tt_gen++;
        if (tt_gen == 0) {
          memset(thread_tt, 0, TT_SIZE * sizeof(TTEntry));
          tt_gen = 1;
        }
        int best_sc = 0;
        uint16_t best_mv = 0;
        /* 前 6 步加大随机探索噪声以增加开局多样性 */
        int step_noise = g.move_count < 6 ? (noise_cp + 65) : noise_cp;
        uint16_t mv = choose_search_move(&g, nnue, thread_tt, tt_gen, search_depth, step_noise, &rng, &best_sc, &best_mv);
        if (mv == 0) break;

        /* 记录非必杀、非极端分且最优着不是立即吃明子的静态/半静态样本 */
        if (g.move_count >= 2 && g_cnt < 200 && abs(best_sc) <= 3000 &&
            best_mv != 0 && !is_revealed(g.pub_board[best_mv & 0x7f])) {
          PubSearch ps;
          build_pub_from_real(&g, &ps, NULL, NULL, 0);
          for (int k = 0; k < MAX_ACTIVE_SPARSE; k++) g_sparse[g_cnt][k] = (uint16_t)NNUE_V2_SPARSE_DIM;
          extract_nnue_v2_features(&ps, g_sparse[g_cnt], g_dense[g_cnt]);
          g_score[g_cnt] = (float)best_sc;
          g_stm[g_cnt] = g.turn;
          g_cnt++;
        }

        apply_real_move(&g, mv);
      }

      if (g_cnt == 0) continue;

      int start_idx = 0;
      #pragma omp critical
      {
        if (total_written < max_samples) {
          start_idx = total_written;
          int take = g_cnt;
          if (start_idx + take > max_samples) take = max_samples - start_idx;
          total_written += take;
          g_cnt = take;
        } else {
          g_cnt = 0;
        }
      }

      for (int i = 0; i < g_cnt; i++) {
        int idx = start_idx + i;
        memcpy(out_sparse + (size_t)idx * MAX_ACTIVE_SPARSE, g_sparse[i], MAX_ACTIVE_SPARSE * sizeof(uint16_t));
        memcpy(out_dense + (size_t)idx * NNUE_DENSE_DIM, g_dense[i], NNUE_DENSE_DIM * sizeof(float));
        out_score[idx] = g_score[i];
        float res = 0.5f;
        if (g.winner >= 0) res = (g.winner == g_stm[i]) ? 1.0f : 0.0f;
        out_result[idx] = res;
        if (out_game_id) out_game_id[idx] = game_id_offset + gi;
      }
    }

    free(thread_tt);
  }

  return total_written;
}

JIEQI_API void run_arena_match(
    int num_pairs,
    uint64_t base_seed,
    int search_depth,
    int slot_a,
    int slot_b,
    int *out_stats) {
  init_zobrist();
  const NnueModel *ma = (slot_a >= 0 && slot_a <= 1 && g_models[slot_a].enabled) ? &g_models[slot_a] : NULL;
  const NnueModel *mb = (slot_b >= 0 && slot_b <= 1 && g_models[slot_b].enabled) ? &g_models[slot_b] : NULL;

  int wins_a = 0, wins_b = 0, draws = 0;

  #pragma omp parallel reduction(+:wins_a, wins_b, draws)
  {
    TTEntry *thread_tt = (TTEntry *)calloc(TT_SIZE, sizeof(TTEntry));
    uint8_t tt_gen = 1;

    #pragma omp for schedule(dynamic, 2)
    for (int p = 0; p < num_pairs; p++) {
      uint64_t deal_seed = base_seed + (uint64_t)p * 11400714819323198485ULL + 31ULL;
      for (int swap = 0; swap < 2; swap++) {
        RealGame g;
        init_real_game(&g, deal_seed, g_is_faction);
        uint64_t rng = deal_seed ^ (uint64_t)(swap + 1) * 0x9e3779b97f4a7c15ULL;
        const NnueModel *red_m = swap == 0 ? ma : mb;
        const NnueModel *blk_m = swap == 0 ? mb : ma;

        while (g.winner < 0 && !g.draw && g.move_count < 220) {
          tt_gen++;
          if (tt_gen == 0) {
            memset(thread_tt, 0, TT_SIZE * sizeof(TTEntry));
            tt_gen = 1;
          }
          const NnueModel *cur = g.turn == SIDE_RED ? red_m : blk_m;
          int sc = 0;
          uint16_t mv = choose_search_move(&g, cur, thread_tt, tt_gen, search_depth, 4, &rng, &sc, NULL);
          if (mv == 0) break;
          apply_real_move(&g, mv);
        }

        if (g.winner < 0) {
          draws++;
        } else {
          int a_side = swap == 0 ? SIDE_RED : SIDE_BLACK;
          if (g.winner == a_side) wins_a++;
          else wins_b++;
        }
      }
    }

    free(thread_tt);
  }

  out_stats[0] = wins_a;
  out_stats[1] = wins_b;
  out_stats[2] = draws;
}

static int8_t decode_init_char(char ch) {
  switch (ch) {
    case 'K': return rev_code(SIDE_RED, PT_KING);
    case 'A': return rev_code(SIDE_RED, PT_ADVISOR);
    case 'E': return rev_code(SIDE_RED, PT_ELEPHANT);
    case 'H': return rev_code(SIDE_RED, PT_HORSE);
    case 'R': return rev_code(SIDE_RED, PT_CHARIOT);
    case 'C': return rev_code(SIDE_RED, PT_CANNON);
    case 'P': return rev_code(SIDE_RED, PT_SOLDIER);
    case 'k': return rev_code(SIDE_BLACK, PT_KING);
    case 'a': return rev_code(SIDE_BLACK, PT_ADVISOR);
    case 'e': return rev_code(SIDE_BLACK, PT_ELEPHANT);
    case 'h': return rev_code(SIDE_BLACK, PT_HORSE);
    case 'r': return rev_code(SIDE_BLACK, PT_CHARIOT);
    case 'c': return rev_code(SIDE_BLACK, PT_CANNON);
    case 'p': return rev_code(SIDE_BLACK, PT_SOLDIER);
    default:  return EMPTY;
  }
}

/**
 * 按前端导出的 GameRecord (init 32字符 + moves 数组) 精确复盘：
 * - 可逐手输出引擎最优着与估值（供 AI 失误/复盘分析）
 * - 可同步提取 NNUE v2 训练样本 (sp, dn, sc, rs, gid)，与 generate_selfplay_batch 完全同构
 *
 * winner_override: -1=使用复盘终局判定, 0=红胜, 1=黑胜, 2=和棋
 */
JIEQI_API int replay_and_extract_record(
    const char *init_str,
    const uint16_t *moves,
    int num_moves,
    int is_faction,
    int winner_override,
    int search_depth,
    int model_slot,
    int game_id,
    int min_ply,
    int skip_tactical_capture,
    int max_samples,
    uint16_t *out_sparse,
    float *out_dense,
    float *out_score,
    float *out_result,
    int32_t *out_game_id,
    uint16_t *out_ply_best_mv,
    int32_t *out_ply_best_sc,
    int32_t *out_ply_turn) {
  if (!init_str || strlen(init_str) < 32) return -1;
  init_zobrist();

  RealGame g;
  memset(&g, 0, sizeof(RealGame));
  g.turn = SIDE_RED;
  g.is_faction = is_faction ? 1 : 0;
  g.red_king_sq = -1;
  g.black_king_sq = -1;
  g.winner = -1;

  for (int i = 0; i < 32; i++) {
    int8_t tc = decode_init_char(init_str[i]);
    if (tc == EMPTY) return -1;
    int sq = INITIAL_SLOTS[i].row * 9 + INITIAL_SLOTS[i].col;
    g.pub_board[sq] = dark_code(INITIAL_SLOTS[i].slot_side, INITIAL_SLOTS[i].slot_type);
    g.true_code[sq] = tc;
  }
  g.pos_hashes[0] = hash_real_game(&g);
  g.pub_hashes[0] = hash_pub_board(g.pub_board, g.turn, g.is_faction);

  const NnueModel *nnue = (model_slot >= 0 && model_slot <= 1 && g_models[model_slot].enabled)
                              ? &g_models[model_slot]
                              : NULL;
  TTEntry *thread_tt = (TTEntry *)calloc(TT_SIZE, sizeof(TTEntry));
  if (!thread_tt) return -1;
  uint8_t tt_gen = 1;
  uint64_t rng = ((uint64_t)(uint32_t)game_id + 1ULL) * 0x9e3779b97f4a7c15ULL;

  int sample_cnt = 0;
  int *sample_stm = (max_samples > 0) ? (int *)malloc((size_t)max_samples * sizeof(int)) : NULL;

  for (int i = 0; i < num_moves; i++) {
    if (g.winner >= 0 || g.draw) break;

    tt_gen++;
    if (tt_gen == 0) {
      memset(thread_tt, 0, TT_SIZE * sizeof(TTEntry));
      tt_gen = 1;
    }

    int best_sc = 0;
    uint16_t best_mv = 0;
    if (search_depth > 0) {
      choose_search_move(&g, nnue, thread_tt, tt_gen, search_depth, 0, &rng, &best_sc, &best_mv);
    }

    if (out_ply_best_mv) out_ply_best_mv[i] = best_mv;
    if (out_ply_best_sc) out_ply_best_sc[i] = best_sc;
    if (out_ply_turn) out_ply_turn[i] = g.turn;

    int can_sample = (out_sparse && out_dense && out_score && out_result && sample_stm &&
                      g.move_count >= min_ply && sample_cnt < max_samples &&
                      abs(best_sc) <= 3000 &&
                      (!skip_tactical_capture || (best_mv != 0 && !is_revealed(g.pub_board[best_mv & 0x7f]))));
    if (can_sample) {
      PubSearch ps;
      build_pub_from_real(&g, &ps, NULL, NULL, 0);
      uint16_t *sp_dst = out_sparse + (size_t)sample_cnt * MAX_ACTIVE_SPARSE;
      float *dn_dst = out_dense + (size_t)sample_cnt * NNUE_DENSE_DIM;
      for (int k = 0; k < MAX_ACTIVE_SPARSE; k++) sp_dst[k] = (uint16_t)NNUE_V2_SPARSE_DIM;
      extract_nnue_v2_features(&ps, sp_dst, dn_dst);
      out_score[sample_cnt] = (float)best_sc;
      sample_stm[sample_cnt] = g.turn;
      if (out_game_id) out_game_id[sample_cnt] = game_id;
      sample_cnt++;
    }

    apply_real_move(&g, moves[i]);
  }

  int final_winner = g.winner;
  if (winner_override == 0) final_winner = SIDE_RED;
  else if (winner_override == 1) final_winner = SIDE_BLACK;
  else if (winner_override == 2) final_winner = -1;

  for (int k = 0; k < sample_cnt; k++) {
    float res = 0.5f;
    if (final_winner >= 0) res = (final_winner == sample_stm[k]) ? 1.0f : 0.0f;
    out_result[k] = res;
  }

  if (sample_stm) free(sample_stm);
  free(thread_tt);
  return sample_cnt;
}
