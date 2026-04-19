/**
 * (다) QA Prompt Ablation harness — 공유 타입.
 *
 * 도시/기능명세 §E4 실험 인프라. 엔진 본체와 분리된 harness 계층.
 * α (DOSI internal) · β (ChromaDB verbatim) retrieval × P0/P1/P2β/P2α prompt.
 * Generator: Claude Haiku 4.5 / Judge: Claude Sonnet 4.6 (2-layer).
 */

import type { Shard, SpatialHint } from '../../src/types.js';
import type { ScenePromptInternal } from '../../src/prompt-renderer.js';

// ═══════════════════════════════════════════════════
// LongMemEval 데이터
// ═══════════════════════════════════════════════════

export interface SessionTurn {
  role: 'user' | 'assistant';
  content: string;
  has_answer?: boolean;
}

export interface SessionRecord {
  sessionId: string;
  date: string;         // YYYY-MM-DD (세션 헤더·temporal reasoning용)
  turns: SessionTurn[];
}

export interface QAQuestion {
  id: string;
  type: string;                    // single-session-user / multi-session / temporal-reasoning / ...
  question: string;
  groundTruth: string;             // canonical answer text
  questionDate?: string;
  expectedSessionIds: string[];
}

// ═══════════════════════════════════════════════════
// Retrieval
// ═══════════════════════════════════════════════════

/** Retrieval 결과 — session 단위 (β도 session 단위 인제스트 확정, Option X) */
export interface RetrievalHit {
  sessionId: string;
  score: number;
  rank: number;
  /** DOSI shard 매핑 (Option X: β도 같은 shard 역매핑 유지) */
  dosiShardIds: string[];
}

// alpha_dosi (단일) · alpha_dosi_off / alpha_dosi_similarity / alpha_dosi_urban_plan (3-way) · beta_chroma
export type RetrieverName = string;

/** Retrieval 결과 묶음 — hits + (Option X로) DOSI scene 구조체. */
export interface RetrievalResult {
  hits: RetrievalHit[];
  /** DOSI 엔진이 같은 쿼리로 내놓은 scene 구조체. P1·P2 prompt 조립에 사용.
   *  α에선 항상 제공, β에선 Option X 구현 시 제공. */
  scenePromptInternal?: ScenePromptInternal;
  /** 해당 쿼리 활성 scene summary 리스트 (P1 전용) */
  sceneSummaries?: string[];
}

export interface Retriever {
  readonly name: RetrieverName;
  /** 데이터 인제스트 — 실험 시작 시 1회 */
  ingest(sessions: SessionRecord[]): Promise<void>;
  /** 쿼리에 대한 top-k session 반환 + (α/Option X β) scene 구조체 */
  retrieve(question: QAQuestion, topK: number): Promise<RetrievalResult>;
}

// ═══════════════════════════════════════════════════
// Prompt 변종
// ═══════════════════════════════════════════════════

export type PromptVariant =
  | 'P0'         // verbatim top-k session concat — MemPalace식 baseline
  | 'P1'         // P0 + scene summary 한 줄
  | 'P2_beta'    // DOSI scene prompt — renderer β mode · flat layout (V1)
  | 'P2_alpha'   // DOSI scene prompt — renderer α mode · flat layout (spatial naming 제거)
  | 'P2_beta_v3'; // DOSI scene prompt — renderer β mode · scene-grouped layout (V3, 2026-04-18 Phase III)

export const ALL_PROMPT_VARIANTS: PromptVariant[] = ['P0', 'P1', 'P2_beta', 'P2_alpha', 'P2_beta_v3'];

/** Prompt 빌더 입력 — retrieval 결과 + DOSI 엔진 산출물(있으면) + 세션 원본 */
export interface PromptBuildContext {
  question: QAQuestion;
  hits: RetrievalHit[];
  /** sessionId → SessionRecord (P0·P1 verbatim 렌더용) */
  sessionsById: Map<string, SessionRecord>;
  /** DOSI 엔진의 내부 구조체 — P1·P2에서만 사용. α에선 DOSI 인제스트, β에서도 Option X로 접근. */
  scenePromptInternal?: ScenePromptInternal;
  /** 해당 쿼리의 활성 scene summary — P1에서 사용 */
  sceneSummaries?: string[];
  /** 토큰 cap (Memory Context 블록 상한, ~4000 권장) */
  maxContextTokens: number;
}

export interface BuiltPrompt {
  /** system message */
  system: string;
  /** user message */
  user: string;
  /** 토큰 추정치 (system + user) */
  tokenEstimate: number;
}

export interface PromptBuilder {
  build(variant: PromptVariant, ctx: PromptBuildContext): BuiltPrompt;
}

// ═══════════════════════════════════════════════════
// Generator (Haiku 4.5)
// ═══════════════════════════════════════════════════

export interface GeneratorRequest {
  system: string;
  user: string;
  model: string;          // 'claude-haiku-4-5-20251001' 등
  temperature?: number;   // 기본 0
  maxTokens?: number;     // 기본 512
}

export interface GeneratorResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  elapsedMs: number;
}

export interface Generator {
  readonly model: string;
  generate(req: GeneratorRequest): Promise<GeneratorResponse>;
}

// ═══════════════════════════════════════════════════
// Judge (2-layer)
// ═══════════════════════════════════════════════════

export type JudgeLayer = 1 | 2;
export type JudgeScore = 0 | 1 | 2 | 3; // 0 틀림 ~ 3 완벽

export interface JudgeVerdict {
  layer: JudgeLayer;
  score: JudgeScore;
  missingKeyFact?: boolean;
  hallucination?: boolean;
  reason?: string;
  /** LLM judge를 실제 호출했는가 (cost 추적용) */
  llmCalled: boolean;
  costUsd?: number;
}

export interface Judge {
  readonly model: string; // judge LLM identifier (Sonnet 4.6)
  judge(question: QAQuestion, candidate: string): Promise<JudgeVerdict>;
}

// ═══════════════════════════════════════════════════
// Trial 결과 + 집계
// ═══════════════════════════════════════════════════

export interface TrialResult {
  questionId: string;
  questionType: string;
  retriever: RetrieverName;
  variant: PromptVariant;
  generatedText: string;
  verdict: JudgeVerdict;
  promptTokens: number;
  outputTokens: number;
  generatorCostUsd: number;
  judgeCostUsd: number;
  elapsedMs: number;
}

export interface AggregateMetrics {
  n: number;
  binaryAccuracy: number;    // score ≥ 2 비율
  gradedMean: number;        // 0~3 평균
  hallucinationRate: number;
  missingKeyFactRate: number;
  avgPromptTokens: number;
  avgOutputTokens: number;
  totalCostUsd: number;
}

export interface RunConfig {
  retrievers: Retriever[];
  variants: PromptVariant[];
  questions: QAQuestion[];
  sessions: SessionRecord[];
  topK: number;                       // 기본 5
  maxContextTokens: number;           // 기본 4000
  generator: Generator;
  judge: Judge;
  promptBuilder: PromptBuilder;
  outputDir: string;                  // 결과 JSON/MD 저장 경로
  /** Pilot flag — true면 진행상황 자주 출력. */
  verbose?: boolean;
  /** DOSI 엔진 (α retrieval + P1/P2 prompt 조립에 필요). β 단독 실험에선 optional. */
  dosiEngine?: unknown;               // SpatialMemoryEngine — circular import 회피
}
