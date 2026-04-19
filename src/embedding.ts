/**
 * DOSI Embedding 검색 레이어.
 *
 * Xenova/transformers.js로 로컬 sentence embedding 생성.
 * 모델: all-MiniLM-L6-v2 (384차원, 영어 최적화, 다국어 기본 지원)
 *
 * 첫 실행 시 모델 다운로드 (~80MB). 이후 캐시.
 */

let pipeline: any = null;
let extractor: any = null;

/** 모델 로드 (lazy — 첫 호출 시 초기화) */
async function getExtractor() {
  if (extractor) return extractor;
  if (!pipeline) {
    const mod = await import('@xenova/transformers');
    pipeline = mod.pipeline;
  }
  extractor = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
    quantized: true,  // 양자화 모델 사용 (더 작고 빠름)
  });
  return extractor;
}

/** 텍스트 → 384차원 벡터 */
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
