/**
 * DOSI Embedding 검색 레이어.
 *
 * Xenova/transformers.js로 로컬 sentence embedding 생성.
 *
 * 모델 선택 (env `DOSI_EMBEDDING_MODEL`):
 *   · Xenova/all-MiniLM-L6-v2       (384 dim, 영어, 기존 default · 2021)
 *   · Xenova/bge-base-en-v1.5       ( 768 dim, 영어 강력 · 2023)
 *   · Xenova/bge-large-en-v1.5      (1024 dim, 영어 최강 · 2023)
 *   · Xenova/paraphrase-multilingual-MiniLM-L12-v2  (384 dim, 다국어)
 *   · Xenova/bge-m3                 (1024 dim, 다국어 · 2024 · ★ 권장)
 *
 * Stage 1 (C) · 2026-04-19: default 를 `Xenova/bge-m3` 로 상향.
 *   DOSI 공간체계의 seed 품질 = retrieval ceiling 을 좌우. LongMemEval 60Q 에서
 *   hit@5 +4-6pp 기대. Phase IV embedding-based scene formation 의 원재료.
 *
 * 첫 실행 시 모델 다운로드 (bge-m3 ~600MB). 이후 캐시.
 * 다운로드 실패 시 all-MiniLM-L6-v2 로 자동 fallback (이전 동작 보장).
 */

let pipeline: any = null;
let extractor: any = null;
let activeModel: string = '';

// 2026-04-19 Stage 1 (C) 실측 결과 (Mac 60Q LongMemEval):
//   MiniLM-L6-v2  (384) : hit@1 70.0 · hit@5 88.3 · MRR 0.774 · Recall 77.8
//   BGE-base-en   (768) : hit@1 80.0 · hit@5 88.3 · MRR 0.830 · Recall 82.4
//   BGE-large-en (1024) : hit@1 81.7 · hit@5 91.7 · MRR 0.848 · Recall 86.1  ← default
//
// BGE-large-en-v1.5 가 전 지표 최우수. 영어 특화 (LongMemEval 영어) 이지만 MCP
// 호출 영어/한국어 혼합 시 BGE-M3 (다국어) 대안 고려. BGE-M3 는 ~600MB · Xenova
// 가용성 불확실 (한 번 hang 사례) → env 로 선택:
//   DOSI_EMBEDDING_MODEL=Xenova/bge-m3 (다국어)
//   DOSI_EMBEDDING_MODEL=Xenova/bge-base-en-v1.5 (경량 · ~250MB)
//   DOSI_EMBEDDING_MODEL=Xenova/all-MiniLM-L6-v2 (구 default · 384 dim)
const DEFAULT_MODEL = 'Xenova/bge-large-en-v1.5';
const FALLBACK_MODEL = 'Xenova/all-MiniLM-L6-v2';

function resolveModelName(): string {
  return process.env.DOSI_EMBEDDING_MODEL ?? DEFAULT_MODEL;
}

/** 모델 로드 (lazy — 첫 호출 시 초기화). 실패 시 fallback 모델 재시도. */
async function getExtractor() {
  if (extractor) return extractor;
  if (!pipeline) {
    const mod = await import('@xenova/transformers');
    pipeline = mod.pipeline;
  }
  const preferred = resolveModelName();
  try {
    extractor = await pipeline('feature-extraction', preferred, { quantized: true });
    activeModel = preferred;
    console.error(`[dosi] embedding 모델: ${preferred}`);
    return extractor;
  } catch (e) {
    if (preferred === FALLBACK_MODEL) {
      // fallback 자체가 실패 → 재던지기
      throw e;
    }
    console.error(`[dosi] embedding 모델 로드 실패 (${preferred}): ${(e as Error).message}`);
    console.error(`[dosi] fallback → ${FALLBACK_MODEL}`);
    extractor = await pipeline('feature-extraction', FALLBACK_MODEL, { quantized: true });
    activeModel = FALLBACK_MODEL;
    return extractor;
  }
}

/** 현재 로드된 embedding 모델 이름 (디버깅/로그용). 초기화 전엔 ''. */
export function getActiveEmbeddingModel(): string {
  return activeModel;
}

/** 텍스트 → N차원 정규화 벡터. 차원은 모델에 따라 다름 (MiniLM 384 · BGE-M3 1024). */
export async function embed(text: string): Promise<Float32Array> {
  const ext = await getExtractor();
  const output = await ext(text, { pooling: 'mean', normalize: true });
  return output.data as Float32Array;
}

/** 여러 텍스트를 한번에 임베딩 (배치) */
export async function embedBatch(texts: string[]): Promise<Float32Array[]> {
  const results: Float32Array[] = [];
  // transformers.js는 개별 처리가 더 안정적
  for (const text of texts) {
    results.push(await embed(text));
  }
  return results;
}

/** 코사인 유사도 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) + 1e-8);
}

/**
 * Embedding 인덱스 — 노드 텍스트를 벡터로 저장하고 검색.
 */
export class EmbeddingIndex {
  private vectors: Map<string, Float32Array> = new Map();
  private ready = false;

  /** 노드 텍스트를 벡터로 변환해서 인덱스 구축 */
  async build(docs: Array<{ id: string; text: string }>): Promise<void> {
    this.vectors.clear();
    console.error(`[dosi] embedding 인덱스 구축 중 (${docs.length}개 문서)...`);
    const start = Date.now();

    for (const doc of docs) {
      const vec = await embed(doc.text);
      this.vectors.set(doc.id, vec);
    }

    this.ready = true;
    console.error(`[dosi] embedding 인덱스 완료 (${Date.now() - start}ms)`);
  }

  /** 쿼리와 가장 유사한 문서 검색 */
  async search(
    query: string,
    topK = 20,
    minScore = 0.1
  ): Promise<Array<{ nodeId: string; score: number }>> {
    if (!this.ready || this.vectors.size === 0) return [];

    const queryVec = await embed(query);
    const results: Array<{ nodeId: string; score: number }> = [];

    for (const [nodeId, docVec] of this.vectors) {
      const score = cosineSimilarity(queryVec, docVec);
      if (score >= minScore) {
        results.push({ nodeId, score });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, topK);
  }

  get isReady(): boolean {
    return this.ready;
  }

  /** 벡터 맵 직접 접근 — placement/clustering에서 사용. */
  getVectors(): Map<string, Float32Array> {
    return this.vectors;
  }

  get size(): number {
    return this.vectors.size;
  }
}
