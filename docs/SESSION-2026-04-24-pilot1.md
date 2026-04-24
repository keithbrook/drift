# Pilot 1 · Shard-level embedding edges (Graph RAG 방향)

> 2026-04-24 · Fix 3 의 edgeKind 를 token → embedding 으로 분기 추가하고 측정.
> 배경: user 비전 "shard-as-node + emergent scene entity" 가 Graph RAG 에 더 근접.
> 목표: shard-level embedding edges 가 BM25+embedding hybrid seed 와 **직교**한
> signal 을 주어 candidate pool 확장의 upside 를 여는지 확인. LLM 비용 0.

## 0. 결론 (TL;DR · 중요)

**Pilot 1 도 가설 기각**. embedding edges 가 평균 **13.6개** 씩 추가되고 aggressive
weight (3.0) 로 밀어도 r@5 flat · 심지어 r@10 −0.3pp soft regression.

**더 깊은 이유**: DOSI 의 `searchShardsOnly` 가 이미 **BM25 + embedding hybrid**.
즉 "embedding 기반 edge 로 닿지만 seed 에 없는 shard" = hybrid seed 도 이미 낮게
스코어한 shard. 억지로 candidate 에 넣어도 upside 없음.

**Token-edge (Phase 3) 와 Embedding-edge (Pilot 1) 양쪽 모두 hybrid seed 에 흡수
됨**. Graph RAG 의 가치는 **entity-mediated graph** (seed 가 보지 못하는 축) 에서만
나올 가능성. 즉 **entity extraction 이 필수 전제**.

---

## 1. 구현

### 1.1 engine.ts 변경 (~40 LOC)

`DOSI_EDGE_KIND=token|embedding` env 분기 추가. 기본 'token' 유지 · 기존 동작 불변.

```ts
private edgeKind: 'token' | 'embedding' =
  (process.env.DOSI_EDGE_KIND as 'token' | 'embedding') ?? 'token';
private edgeExtensionMinCosine = parseFloat(process.env.DOSI_EDGE_EXTENSION_MIN_COSINE ?? '0.5');
```

Fix 3 블록에 embedding 경로 추가:
- `shardEmbeddingIndex.getVectors()` 로 chunk-level vector map 확보
- `shardChunkToShard` 로 shard-level 대표 vector (첫 chunk) 선택
- 각 seed 별로 non-seed shards 중 cosine ≥ minCosine 인 top-K 수집
- per-seed 이미 top-K 필터 적용 후 globally aggregate → candidate 추가
- propScore 는 cosine 값에 따라 차등 (`0.5 + 0.5 * normalized_weight`)

### 1.2 호환

- 기본 동작 변화 없음 (default kind='token').
- `shardEmbeddingReady=true` 일 때만 embedding 경로 활성화. keyword mode 에서도
  `rebuildIndex()` 로 build 되므로 가능.
- Fix 3 의 다른 env (EXTENSION / TOPK / WEIGHT) 재사용.

## 2. 측정 (10k · keyword · all-variants)

| 설정 | avg 추가 shards | baseline r@5 | baseline r@10 | sceneOn+anchor r@5 |
|---|---|---|---|---|
| off (default) | — | 65.9% | 74.0% | 62.5% |
| kind=token · w=0.3 (Phase 3 재현) | ~2 | 65.9% | 74.0% | 62.5% |
| kind=embedding · cos≥0.5 · TOPK=10 · w=0.3 | 1.7 | 65.9% | 74.0% | 62.5% |
| kind=embedding · cos≥0.5 · TOPK=10 · w=0.7 | 1.7 | 65.9% | 74.0% | 62.5% |
| kind=embedding · **cos≥0.3 · TOPK=20** · w=1.0 | **13.6** | 65.9% | 74.0% | 62.5% |
| kind=embedding · cos≥0.3 · TOPK=20 · **w=3.0** | 13.6 | 65.9% | 73.7% | 62.5% |

Δ vs off:

| 설정 | r@5 Δ | r@10 Δ |
|---|---|---|
| embedding w=1.0, loose threshold | 0 | 0 |
| embedding w=3.0, loose threshold | 0 | −0.3pp (soft regression) |

## 3. 해석

### 3.1 seed 가 이미 hybrid 라는 핵심

`src/engine.ts::searchShardsOnly` (line 3113-3160) 내부:
```ts
const bm25Hits  = this.shardBm25.search(query, topK * 3);
const embHits   = await this.shardEmbeddingIndex.search(query, topK * 3, 0.05);
// scores = ALPHA * BM25 + (1-ALPHA) * embedding
```

즉 DOSI 의 seed (candidateShards) 는 **BM25 ∪ embedding** 둘 다 반영. 따라서:
- "embedding similarity 로 seed 에 링크된 shard 이지만 seed 에 포함 안 됨" 은
  embedding 자체에서도 낮은 점수 받은 shard.
- 이걸 candidate 에 넣어봤자 **hybrid seed 가 이미 한 번 무시한 것을 재활성화**
  하는 꼴. upside 없음.

### 3.2 남는 miss 의 분포 추정

10k baseline r@5=66% 의 miss ~34% 는:
- 일부는 top-30 안에 gold 있지만 rerank 가 top-5 로 못 올림 (Phase 2 Fix 2 에서 r@10
  소폭 개선하는 부분)
- 나머지는 **hybrid top-30 에도 gold 없음** — 이게 hard miss.

Hard miss 의 전형:
- **어휘 mismatch**: 질문 "Seoul" · gold "Gangnam" (동일 entity 다른 표현)
- **Multi-hop**: 질문에서 직접 파악 불가, 인접 맥락 거쳐야 답 찾음.
- **Session-aggregation**: 한 turn 이 아닌 여러 turn 합쳐야 답.

위 셋 다 **shard-shard graph** (token 이든 embedding 이든) 로 해결 어려움. 왜냐하면
hybrid seed 가 놓친 shard 는 의미도 어휘도 query 와 직접 연결 안 되므로 edge 로
닿지도 않음.

### 3.3 Graph RAG 의 진짜 가치 지점

Graph RAG 의 핵심 가치는 **entity-mediated** — query 에서 entity 추출하고, entity
graph 에서 연관 entity 찾고, 그 entity 를 언급한 shards 회수. 이 경로는:
- query ↔ shard 직접 연결이 없어도 entity 를 **중계점**으로 사용
- "Seoul" entity 가 "Gangnam" entity 와 linked 되어 있으면 query "Seoul" 로 gold
  "Gangnam 서술" 에 도달 가능.

이건 **shard-shard edge 로는 불가능**. entity layer 가 필요.

### 3.4 user 비전과의 정합

user 의 shard-as-node 비전은 여전히 유효하지만, **scene 이 emergent entity 역할을
하려면 scene 형성 기준이 embedding cluster 가 아니라 entity co-mention 이어야 함**.
현재 LPA 는 shard 간 token/embedding 유사도로 cluster → hybrid seed 와 redundant.

Entity 를 중계로 하는 scene (= 같은 entity 를 언급하는 shards 묶음) 을 만들면 비로소
"scene 이 entity role 하는" 구조 완성.

## 4. 오늘 실험 전체 (Phase 1 + 2 + 3 + Pilot 1) 의 누적 결론

| Layer B 시도 | 접근 | r@5 Δ @10k | 실패 이유 |
|---|---|---|---|
| Fix 1: scenePropagation=1hop | scene-level Jaccard adjacency | −0.7 ~ −3.8pp | Jaccard ≈ token overlap → BM25 redundant |
| Fix 2: rerank weight 5x | candidate 내부 순서 조정 | 0 | candidate pool 고정 · rerank 만으로 한계 |
| Fix 3: token edge traversal | shared-token edges | 0 ~ −0.9pp | token ≈ BM25 |
| Fix 4: handoffMode=street | street scope filter | 0 | scope 줄이기만 하고 추가 후보 없음 |
| **Pilot 1: embedding edge** | shard-shard cosine | **0 ~ −0.3pp** | **embedding ≈ hybrid seed 일부** |

**5개 fix 모두 실패** · **r@5 @10k 개선 0**. 남은 단 하나의 경로:

**entity 축 도입** — shard-shard graph 를 넘어 entity-mediated graph. 이것만이 현
DOSI pipeline 의 bottleneck 을 벗어날 수 있음.

## 5. 다음 action 의 두 길

### Option 1 · Entity layer 도입 (설계 충실 · 큰 작업)

- LLM 또는 NER 기반 entity extraction layer 구축 (`src/entity-extractor.ts`).
- Entity ↔ shard mention 테이블.
- Scene 재설계: "entity 를 공유하는 shards" 로 cluster.
- Query 에도 entity extraction 적용 → entity-aware retrieval.
- **이게 진짜 Graph RAG**.
- 비용: **2-4주 구현** + ingest LLM 비용 ($50~200 per 10k corpus).
- 결과 불확실 — LongMemEval 의 질문 분포가 entity-centric 이 아닐 수 있음.

### Option 2 · Bench 재평가 (더 빠름 · 메타)

- Microsoft GraphRAG 오픈소스 clone 해서 LongMemEval 10k 에 돌림.
- **Graph RAG 자체가 이 bench 에서 BM25 를 이기는가** 확인.
- 이기면 → DOSI 구현 문제. Option 1 으로 확장.
- 안 이기면 → **bench 와 paradigm mismatch**. DOSI 는 다른 bench (entity-rich /
  multi-hop) 로 측정해야 함.
- 비용: 1-2일.

### Option 3 · DOMO lite 실용 노선 (제품 우선)

- 지금까지 실험으로 확정: shard-shard graph 는 DOSI 가치 안 냄.
- Simplified DOSI 로 INSITE · DOMO lite 출시 우선.
- Entity layer / Graph RAG 는 v0.2 이후.
- 이미 `docs/PATH-BETA-DOMO-LITE-PROMPT.md` + `docs/MOIM-REVIEW-OF-DOMO-LITE.md` 있음.

**제 추천: Option 2 (bench 재평가) → Option 1 (Entity layer) 순차**.

Option 2 가 **이 질문** 에 답함: "DOSI 가 못 해서인가, bench 가 이런 architecture 의
advantage 를 드러내지 않아서인가". 이 답이 나오기 전에 Option 1 의 2-4주 investment
는 위험. Option 2 가 DOSI 의 문제라고 확정지으면 Option 1 은 더 확신 가지고 가능.

## 6. 건드린 파일 / 결과물

- `src/engine.ts` · edgeKind 분기 + embedding edges 로직 (~40 LOC).
- `docs/SESSION-2026-04-24-pilot1.md` (이 문서).
- Results: `benchmark/results/scale/scale-10k-keyword-*-2026-04-24T09-*.json`.
- Logs: `/tmp/pilot1/logs/{10k,1k}-emb-*.log`.

## 7. 재현 커맨드

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/mitm-proxy-ca.pem
export NODE_OPTIONS='--import ./_proxy-setup.mjs'
source .env.local
export DOSI_DOMAIN_INFERENCE=keyword

# embedding edges · loose threshold · aggressive weight
DOSI_EDGE_EXTENSION=1hop DOSI_EDGE_KIND=embedding \
DOSI_EDGE_EXTENSION_MIN_COSINE=0.3 \
DOSI_EDGE_EXTENSION_TOPK=20 \
DOSI_EDGE_EXTENSION_WEIGHT=3.0 \
DOSI_DEBUG=1 \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/pilot1/10k-emb-agg --topk 10 --all-variants
```
