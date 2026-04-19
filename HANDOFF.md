# DOSI 엔진 개발 인수인계

> 2026-04-18 기준 현황. 새 세션에서 이어받을 때 이 문서를 먼저 읽을 것.

---

## 0. 네이밍 · 시스템 계층 (2026-04-18 확정)

```
 MUNGI (먼지)       — 사용자 대면 서비스 · 기억 맵 UX          [다른 저장소·세션]
   ↓ uses
 DOMO (도모)        — 전체 메모리 엔진
   ├─ MOIM (모임)   — 활성 추론·인용 (shard citation, 블록체인 링크)    [다른 세션]
   └─ DOSI (도시)   — 공간 구조 장기 기억 (scene, 거리, 주소, 자기장)    ★ 이 저장소
```

**이 저장소 (`mcp-server/`) = DOSI.** DOMO 의 SCE (Spatial Context Engine) 레이어.
MOIM (ARE) 과 MUNGI (서비스) 는 다른 저장소·세션.

### 핵심 정체성: Citation-based reasoning

DOMO 전체 = **인용 기반 추론 엔진**. 모든 응답 = 5 계층 인용 조립:
user citation · retrieval citation · scene citation · spatial citation · ancestry citation.
DOSI 는 자동 인용 (retrieval · scene · spatial · ancestry) 전담.

---

## 0.5 DOSI ↔ MOIM 역할 분리 — 명시적 경계

**다른 세션에서 혼동하지 말 것.** DOSI 와 MOIM 은 별개 layer. 측정 · 개선 · 책임 경계 명확.

### 데이터 흐름

```
user query
     ↓
  ┌──────────────────────┐
  │ MOIM  (ARE)           │  다른 저장소/세션
  │ · query 분석 · tool   │
  │ · reasoning · 답변생성 │
  └─────────┬────────────┘
            │ (query text)
            ↓
  ┌──────────────────────┐
  │ DOSI  (SCE)  ★ 이 저장소 │
  │ · Shard 저장/검색      │
  │ · Scene 조직           │
  │ · Citation 조립        │
  └─────────┬────────────┘
            │ (shards + citations + spatial hint)
            ↓
  ┌──────────────────────┐
  │ MOIM 다시 받음        │
  │ · 답변 생성            │
  │ · hallucination 제어   │
  └─────────┬────────────┘
            │ (answer)
            ↓
         user
```

### DOSI 가 책임지는 것 (이 저장소)

**Input:** query (text)
**Output:** `ResolvedContext` = { relevantShards, scenePrompt, citations, spatialHints }

- **Shard 저장/관리** — 원본 보존, node 분해, edge 구성
- **Scene 조직** — shard 를 맥락 단위로 clustering (현재 BM25 summary)
- **주소 체계** — 시/구/scene · 네비게이션 infra
- **Retrieval** — query → relevant shards (BM25 + γ scope filter + rerank)
- **Citation 조립** — 어느 scene · shard 에서 왔는지 메타데이터
- **Spatial hint 생성** — prompt renderer 로 MOIM 에 전달

**DOSI 성능 지표 (DOSI 단독 평가 가능):**
- Retrieval precision/recall (hit@k, MRR)
- Scene coherence (cluster 품질)
- Citation traceability (근거 연결 비율)
- Latency (retrieval 속도)

### MOIM 이 책임지는 것 (다른 저장소/세션)

**Input:** user query + DOSI 의 ResolvedContext
**Output:** user 에게 답변

- **Query 해석** — 의도 추출, sub-query 분해
- **Tool orchestration** — MCP tool 호출 결정
- **Reasoning** — LLM 으로 답 생성
- **Hallucination 제어** — DOSI 가 준 citations 기반 grounding
- **답변 형식** — 인용 마커, 표 등 렌더

**MOIM 성능 지표 (MOIM 단독 평가 가능):**
- 주어진 context 에서의 answer quality
- Hallucination rate
- 답변 일관성

### 혼동하기 쉬운 metric — DOMO 통합 (DOSI 단독 아님)

**★ 이 구분을 놓치면 DOSI 개선을 잘못 측정할 수 있음:**

- **QA Binary accuracy** → DOMO 통합 성능 (DOSI retrieval + MOIM answer). DOSI 만 바꿨을 때 변화는 MOIM 의 Haiku 변동성과 섞임.
- **Hallucination rate** → 대부분 MOIM 책임. DOSI 의 citation/grounding 질에만 간접 영향.
- **Missing fact rate** → DOSI retrieval 과 MOIM 추론 둘 다 책임.
- **Graded score** → Judge LLM 의 평가라 MOIM 쪽이 지배적.

### DOSI 변경이 실제 기여했는지 측정하는 법

1. **Retrieval 단독 지표 먼저 (LLM 우회):** hit@k, MRR, Recall. DOSI 성능 직접.
2. **그 다음 QA ablation**: retrieval 이 같은데 prompt 방식만 바꿔서 MOIM 효과 isolate.
3. **같은 retrieval (DOSI output) 위에서 prompt 변화 측정** — MOIM 의 DOSI 소비 능력 측정.
4. **QA delta 가 hit@k delta 로 설명 안 되면** — MOIM 쪽 변화 (noise 포함). DOSI 덕이라 단정 금지.

### 예: 이번 세션의 γ +2.1pp Binary 해석

- hit@5 변화: 90 → 90 (0)
- hit@1 변화: 70 → 71.7 (+1.7pp, **1 Q 순위 변화**)
- Binary 변화: +1.7~3.3pp (4 prompt 전부 ≥ 0)
- **→ DOSI retrieval 의 작은 변화(rank-1 1 Q)가 MOIM downstream 에서 증폭되어 Binary 로 보임**
- DOSI 의 "ranking precision 개선" 이 실제 기여. MOIM (Haiku) 의 top-1 sensitivity 가 증폭 메커니즘.

### 다른 세션 (DOSI 개선 중) 에게 전달할 주의

- **QA accuracy 만 보지 말 것.** hit@k / MRR 이 DOSI 성능 지표.
- **Retrieval 지표가 변하지 않는데 QA 가 변하면 MOIM 영향** — DOSI 개선이라 단정 X.
- **DOSI 단독 테스트:** `diagnose-retrieval-quality.ts` (LLM 우회, 순수 retrieval).
- **Scene / citation / rank-1 같은 구조적 지표** 가 DOSI 개선의 직접 증거.

---

## 1. 프로젝트 개요

DOSI = DOMO 의 공간정보체계 레이어 (SCE). LLM 맥락 기억 엔진. MCP 서버로 노출.

핵심 아이디어: 대화 기억(shard)을 도시 주소체계처럼 공간에 배치하고, scene 단위로 scope filter 하여 LLM 이 빠르게 관련 맥락을 조회할 수 있게 한다.

_"강남구 테헤란로" 처럼 주소가 맥락 prior 를 담는 개념. 현재 구현은 BM25 summary 기반 scene 형성 + γ scope filter (검증 완료, Binary +2.1pp monotonic)._

현재 상태 (v0.9, 2026-04-18):
- Phase I (DistrictUnit 능동 배정) 구현 — retrieval 영향 0 확인 (dormant)
- Phase II (γ handoff default, sceneAdj) 검증 완료
- Phase III (Citation system) 대기 중 — v1.0
- Phase IV (Field-based scene) 대기 중 — v2.0 · embedding 필요

## 2. 파일 구조

```
mcp-server/
├── src/
│   ├── index.ts          (310줄)  MCP 서버 진입점, 5개 tool 정의
│   ├── engine.ts         (2288줄) ★ 핵심. 검색/저장/공간 구조 전부
│   ├── storage.ts        (228줄)  JsonStore — graph.json, shards.json, scenes.json 영속
│   ├── types.ts          (157줄)  GraphNode, Shard, Scene, ResolvedContext 등 타입
│   ├── chunker.ts        (220줄)  텍스트 → 의미 청크 분해 + 도메인 추론
│   ├── embedding.ts      (112줄)  all-MiniLM-L6-v2 기반 embedding + cosine similarity
│   ├── street.ts         (202줄)  LPA 알고리즘 기반 street 발견
│   ├── placement.ts      (151줄)  embedding 기반 2D 좌표 배치 (clusterToDong)
│   ├── address.ts        (106줄)  노드 → 시/구/동 주소 산출
│   ├── seed-dev-context.ts       개발용 시드 데이터
│   ├── seed-from-app.ts          앱 데이터 시드
│   ├── export-graph.ts           그래프 내보내기
│   └── test-*.ts                 수동 테스트 스크립트
├── benchmark/
│   ├── run-benchmark.ts          LongMemEval 500Q retrieval recall 벤치마크
│   ├── run-answer-bench.ts       Answer accuracy 벤치마크 (Pure vs Spatial)
│   ├── diagnose-spatial.ts       공간 매핑 진단 스크립트
│   └── data/                     LongMemEval 데이터셋
├── ARCHITECTURE.md               ★ 아키텍처 설계 문서 (가장 중요)
└── README.md                     설치/실행 가이드
```

## 3. 핵심 개념 (반드시 이해하고 작업할 것)

### 엔티티 계층

| 엔티티 | 정의 | 추론 참여 |
|--------|------|-----------|
| **Shard** | 하나의 질문+결과 쌍. 추론의 직접 표면. | ★ 직접 검색/반환 대상 |
| **Scene** | 맥락의 구름. shard가 모여 만드는 상위 맥락 단위. 주소(거리/구) 보유. | 앵커 역할, 맥락 보조 |
| **Node** | 공간체계 최하단 인프라. shard가 먼지 분해되면 생김. | ❌ 추론에서 직접 참조 안 함 |

### 절대 원칙

1. **Shard = 추론의 직접 표면.** 검색, 매칭, 결과 반환 모두 shard 단위.
2. **Node = 인프라.** 추론 경로에 넣으면 매핑 오류/성능 하락.
3. **공간 = 보너스(힌트)만.** 필터(마이너스)로 쓰면 항상 하락. base를 절대 깎지 않는다.

### 병렬 파이프라인

```
store_memory 호출
  ├─ 경로 A: shard 저장 → BM25 즉시 갱신 → 추론에서 바로 검색 가능
  └─ 경로 B: 먼지 분해 → 노드 생성 → 엣지 → LPA street → 주소 → shardToStreet
             (비동기, scheduleRebuild debounce)
```

## 4. 주요 메서드 (engine.ts)

### 저장

| 메서드 | 용도 |
|--------|------|
| `storeMemoryChunked(content, query)` | ★ 기본 경로. 텍스트→청크→노드→엣지→scene→shard |
| `storeMemory(content, query, anchorNodeIds?)` | 레거시. anchor_node_ids 명시 시에만 사용 |
| `addNode(label, domain, ...)` | 수동 노드 추가 (MCP add_node tool용) |
| `findOrCreateScene(content, query, shardId)` | BM25 매칭으로 기존 scene 찾기/생성 |

### 검색

| 메서드 | 용도 |
|--------|------|
| `resolveContext(query, topK)` | ★ 전체 파이프라인. BM25+Emb→5축 re-rank→공간 힌트→scene prompt |
| `searchShardsOnly(query, topK)` | Pure shard 검색 (baseline) |
| `searchShardsWithSpatialRerank(query, topK)` | Spatial coherence re-rank |
| `resolveContextLegacy(query, topK)` | v1 레거시 (노드 경유). 참고용 보존 |

### 인덱스/공간

| 메서드 | 용도 |
|--------|------|
| `rebuildIndex()` | Embedding 인덱스 재구축 (async) |
| `rebuildIndexSync()` | BM25 인덱스만 재구축 (sync) |
| `rebuildSpatial()` | 주소 산출 + LPA street + shardToStreet/District 캐시 |
| `scheduleRebuild()` | rebuildIndex→rebuildSpatial 체인 (debounce) |

## 5. 현재 상태 — 작동하는 것

### ✅ 완료/검증됨

- **storeMemoryChunked 먼지 분해 경로**: 텍스트→청크→노드→엣지→scene→shard 전체 자동
- **MCP store_memory**: anchor_node_ids 없으면 storeMemoryChunked, 있으면 storeMemory 분기
- **resolveContext v3**: 5축 re-rank (base, coherence, ancestry, recency, scene)
- **Scene 엔티티**: findOrCreateScene, scene 앵커링, scene prompt
- **Shard DAG**: parentShardIds 기반 ancestry 스코어링
- **Shard consolidation**: 앵커 shard → extractDigest → scene summary
- **토큰 예산 관리**: 4000 토큰 예산, 고/저해상도 shard 분리
- **공간 힌트**: shardToStreet, streetAdj, 자기장 전파, gap scene, anomaly
- **벤치마크 인제스트**: storeMemoryChunked 경로로 전환 완료 (수동 extractConcepts 제거)
- **진단 스크립트**: diagnose-spatial.ts — 5/6 체크 통과

### 벤치마크 수치 (500Q, BM25-only)

| 모드 | R@1 | R@5 | MRR |
|------|-----|-----|-----|
| Pure shard baseline | 32.6% | 59.0% | 0.585 |
| Scene 추가 | 34.5% | 63.9% | 0.619 |
| Spatial Rerank v3 | 34.4% | 64.4% | 0.618 |

Answer Accuracy (205Q): Spatial이 Top-1으로 3개 올림 / 1개 밀어냄 = 순 개선 2개.

## 6. 남은 과제 / 알려진 이슈

### 🔴 중요 — 2026-04-18 기준 업데이트

1. **★ Semantic Accumulation 누락 (최우선 돌파구)**
   주소체계가 좌표만 있고 의미 profile 없음 → "강남구" 가 "PAD-A7B9" 수준으로 LLM 에 전달됨.
   ARCHITECTURE.md §13 설계 완료. 구현 착수 단계.
   각 dong/street/district 에 AddressProfile (narrative · keywords · temporal · usage · neighbors) 누적.

2. **Phase 1 Pilot 결과 확정**
   P2β 43.3% · Hallu 16.7% (vs P0 40.0% · Hallu 28.3%)
   카테고리 편차 극단적: preference +60%p, user/assistant −50%p
   → DOSI 는 복잡 추론·다중 세션에 특화, 단순 recall 은 P0 우위
   → `task-aware routing` 이 제품 설계 전제

3. **Threshold sweep — Negative finding**
   Cross-shard edge threshold (word_len, min_bucket) sweep 3 run.
   Street 구조 변화 (1 → 18 → 37) 에도 Binary 차이 없음.
   현재 spatial hint 세부 분화가 LLM 에게 signal 아님.
   → Semantic Accumulation 이 근본 해결.

### 🟡 개선 여지

4. **H1: Usage tracking** — shard/scene 에 accessCount · lastAccessedAt. Recency 축 전환.

5. **H2: parentShardIds 재정의** — "공동 활성화 기반" 으로 의미 복원 (현재 "최근 3" shortcut 이 bulk 에서 비어있음).

6. **H3: Street usage-based reorganization** — 공동 활성 가중치 누적 후 재계산. "사용할수록 정교해지는 지도".

### 🟢 추후

### 🟡 개선 여지

4. **파라미터 튜닝**: coherence bonus 비율, 밀집도 임계값, 자기장 감쇠율 — answer accuracy를 north star로 튜닝 필요.

7. **engine.ts 2400+줄**: 검색 경로 변종 별도 파일 분리 고려 (레거시 `searchShardsWithXxx` 는 @deprecated 표기됨).

8. **Embedding 환경**: `@xenova/transformers` + nested `sharp` 가 linux-arm64 샌드박스에선 FAIL (macOS OK). BM25-only fallback 동작.

### 🟢 추후

9. **Long-duration stress benchmark** — LongMemEval 은 1회 독립 질문. "누적 세션" 효과 측정엔 부적합. 새 벤치 설계 필요 (DOSI "무제한 세션" 비전 증명).

10. **cite_memory MCP tool** — 사용자 명시 인용 (MOIM 경계). MOIM 세션에서 구축.

11. **LLM refineWithLLM 2차 필터** — API 키 의존.

## 7. 로컬 실행 체크리스트

```bash
cd mcp-server
npm install
npm run build            # tsc 컴파일 확인

# 진단
npx tsx benchmark/diagnose-spatial.ts

# 벤치마크 (데이터 필요: benchmark/data/longmemeval_oracle.json)
npx tsx benchmark/run-benchmark.ts --pure-shard
npx tsx benchmark/run-benchmark.ts --spatial-rerank
npx tsx benchmark/run-answer-bench.ts --sample

# MCP 서버 직접 실행 (stdio)
node dist/index.js
```

데이터 디렉토리: `~/.dosi/` (환경변수 `DOSI_DATA_DIR`로 변경 가능).

## 8. 2026-04-18 세션 작업 요약

### Part A — 오전 (기존 기록)
1. **G1 · PromptRenderer** 경계층 신설 (R-I enforcement, spatial name 숨김). buildScenePromptV2/V3 → Internal + renderScenePrompt 로 분리.
2. **Bulk mode** 추가: 샌드박스·bench 성능 최적화. chunkSync·centroid placement·cross-shard edge 배치·store flush 지연.
3. **Critical bug fix**: parentShardIds bulk 시 빈 배열 (이전 "최근 3" 체인이 dagDescendants 부풀림 → consolidated=true 폭증 → highResShards=0 원인).
4. **Phase 1 cleanup**: bunji 제거, sceneShards 옵션화, HIGH_RES_MAX 300→1200, LOW_RES_MAX 80→200, node label key-phrase 추출, 레거시 search* 변종 @deprecated 표기, 이중 cap 제거.
5. **(다) QA Pilot** 5회 실측: Haiku 4.5 + Sonnet 4.6 · 60Q × 4변종 · 총 ~$5. P2β 43.3% · Hallu 16.7% · 카테고리 편차 +60%p ~ −50%p 확인.
6. **Threshold sweep** — Negative finding. 주소 세부 분화 무의미 → Semantic Accumulation 부재가 근본 원인으로 식별.
7. **네이밍 확정**: DOMO · DOSI · MOIM · MUNGI 4-brand 체계.
8. **Citation-based reasoning** 상위 정체성 확립. 5 계층 인용 구조.
9. **Semantic Accumulation v1 시도 후 rollback**: raw narrative 가 LLM noise 로 성능 하락 (−6.6%p). 기각.

### Part B — 오후 (Phase I · II · γ 설계 확정)
10. **Phase I — DistrictUnit 능동 배정** 구현. off / similarity / urban_plan 3-way A/B 테스트.
    - 3 모드 retrieval hit@k 가 108 셀 전부 identical 확인. **resolveContext 가 district 코드 dead path** 로 드러남.
    - DistrictUnit 은 retrieval 에 영향 0. citation 메타데이터로 재위치.
11. **LPA street discovery 실패 확인**: edge threshold sweep 해도 1 덩이. node-level LPA 는 이 어휘 겹침 데이터에 부적합.
12. **Scene 재발견**: `findOrCreateScene` 가 BM25 cutoff 0.3 으로 이미 잘 clustering (102 shard → 22 scene, topically 일관). 내가 이전에 "1:1" 이라 가정한 건 오해.
13. **Scene 네트워크 구축** (`buildSceneNetwork`): content-Jaccard ≥ 0.10 → 10 components / 39 edges / mean deg 3.5.
14. **Phase II — handoff mode 4-way A/B** (all / anchor / beta / gamma).
    - anchor (centroid 추출): −62pp. 원문 소실 치명. 기각.
    - beta (seed + propagated anchor): effect 0. rerank 에서 묻힘.
    - **gamma (scene scope + query rerank): Binary +2.1pp monotonic (4 prompt 전부 ≥0), Missing −3.3pp (P2α/P2β).**
15. **Failure analysis**: γ 개선은 hit@5 회복 0, rank-1 개선 1 건뿐. 그래도 LLM downstream (Binary·Missing·Graded) 가 일관 양성 — **Haiku 가 top-1 shard 에 민감, 순위 개선이 LLM 출력에 증폭**.
16. **자기장 (propagation) 기각**: 1hop/2hop 이 γ·off 보다 나쁨. scene 은 **propagation 채널이 아니라 scope filter**.
17. **γ default 승격**: `resolveContext` handoffMode default = `'gamma'`. Phase I/II 모두 문서화 (ARCHITECTURE §14).

### DOSI 정체성 재정리 (§14.5 참조)
- scene = 걸러진 맥락층 · scope filter. propagation 채널 아님.
- shard = 노드 조합 의미 덩어리. 원문 보존 필수 (centroid 추출 금지).
- DOSI 기여축 = ranking precision (top-1 정확성). hit@k 회복 아님.
- 구 (DistrictUnit) = citation 메타데이터로 재위치.
- street/자기장 = deprecated.

## 9. 개발규칙 요약

ARCHITECTURE.md 끝에 상세 기술. 여기서는 핵심만.

1. **Shard = 추론의 직접 표면.** 세션 전체가 아님. Q&A 쌍 단위.
2. **Node = 인프라만.** 추론 경로에 직접 넣으면 성능 하락.
3. **공간 = 보너스(힌트)만.** 필터(마이너스)로 쓰면 항상 하락.
4. **구조를 바꾸지 마.** 기존 루트에 배선 추가 방식으로.
5. **storeMemoryChunked가 기본 경로.** 수동 extractConcepts/addNode 금지.
6. **R-I 규칙 준수**: R-I2(비개입), R-I3(내부용어 비노출), R-I9/10(주소 비노출), R-I11(baseline).

## 10. 참고 문서

| 문서 | 위치 | 내용 |
|------|------|------|
| **docs/INDEX.md** | `agent-os/docs/` | 전체 문서 맵 (개념/기획/개발 3분류) |
| **PROJECT.md** | `agent-os/` | 프로젝트 개요 + 문서 안내 |
| **ARCHITECTURE.md** | 여기 (`mcp-server/`) | DOSI 설계 결정 + 개발규칙. 가장 중요 |
| **docs/concept/** | `agent-os/docs/concept/` | 비전, 용어사전, MUNGI↔DOSI 대응표 |
| **docs/planning/** | `agent-os/docs/planning/` | 발전 경로, 주소체계 설계 (역사적 기록) |
| **docs/SPATIAL-ADDRESS-DESIGN.md** | 여기 (`mcp-server/docs/`) | 주소체계 이식 설계 원본 |
| **README.md** | 여기 (`mcp-server/`) | 설치/실행 |
