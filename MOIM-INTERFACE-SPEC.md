# MOIM ↔ DOSI 인터페이스 스펙 (Phase A 합의안)

> 2026-04-19 · MOIM 설계 세션에서 작성.
> 짝 문서: `MOIM-DESIGN-PROMPT.md`, `HANDOFF.md §0.5`, `CROSS-SESSION-NOTE.md`, `ARCHITECTURE.md §14~§14.5`.
> 대상 독자: DOSI 세션 (Phase III 구현 시 이 스펙 준수). MOIM 세션 (Phase B/C 구현 시 이 스펙 소비).

---

## 0. 이 문서의 위상

Phase A (인터페이스 합의) 의 결정 사항 고정. Phase B (MOIM 내부) · Phase C (구현) 은 이 스펙을 깨지 않는 선에서 진행.

본 세션 범위:
- MOIM 의 MVP = **Standard + shard-level 적극 소비**
  - Must-have: DOSI 소비, citation-grounded 답변, footnote, R-I9/10 준수, LongMemEval 60Q 기본 작동
  - Should-have: session state, hallucination 제어 (deterministic citation faithfulness)
  - Shard consumption: `scenePrompt` 덤핑 X, `citations[]` 의 shard content 를 prompt assembler 가 선별 주입

---

## 1. Data model — `ResolvedContext.citations[]` (canonical)

```typescript
interface Citation {
  // [1. 내부 identity — MOIM state key · 사용자 노출 절대 X]
  type: 'shard' | 'scene';      // MVP 는 두 타입. domain/district 는 v1.1+
  id: string;                   // DOSI 내부 opaque id (MOIM 내부 저장용)

  // [2. turn-local 사용자 marker — A1 hybrid 의 핵심]
  cite_key: string;             // 'c1', 'c2', ... (score 내림차순, turn 마다 재발급)

  // [2.5. 인용 출처 · 4 채널 구조]
  role: 'anchor' | 'user-pinned' | 'retrieved' | 'hint';
  // anchor       : MOIM 전담 (DOSI 비관여, MOIM working memory 에서 주입)
  // user-pinned  : 사용자가 직접 지정한 shard/scene (DOSI 가 resolve_context 의 pinnedIds 로 받아 tag)
  // retrieved    : DOSI 자동 retrieval · score ≥ threshold_retrieved (default 0.5)
  // hint         : DOSI 자동 retrieval · threshold_hint ≤ score < threshold_retrieved (default 0.25~0.5)

  // [3. LLM 이 먹는 실체]
  content: string;              // shard: 원문 / scene: label + 1-2문장 summary + "includes: [c_k,...]"
  shardIds: string[];           // shard 면 [self.id], scene 이면 member shards
  tokenEstimate: number;

  // [4. grounding]
  score: number;                // 0~1, DOSI retrieval confidence (user-pinned 은 1.0 · anchor 는 MOIM 이 설정)
  reason: string;               // 자연어 근거 ("query 의 '출근길' 맥락과 겹침" · "사용자가 지정")

  // [5. 사용자 노출용 · MOIM 이 footnote 렌더 시 사용]
  label: string;                // DOSI 가 heuristic 으로 자연화 ("출근길 고민 맥락", "4월 13일 대화: '...'")
  spatialLabel?: string;        // 자연어 only ("일상/출근 영역"). 내부 district id 금지 (R-I9/10)

  // [6. DAG · 기본 1-hop]
  ancestry?: {
    parentIds: string[];        // opaque, 사용자 노출 X
    depth: number;              // default 1, full 은 cite_memory 요청 시
  };

  createdAt: number;
}

interface ResolvedContext {
  // v1.0 canonical 필드 (MOIM 이 소비)
  citations: Citation[];

  // v0.9 backward compat (MOIM 은 사용 안 함. DOSI 내부 · 외부 데모용)
  matchedNodes?: Array<GraphNode & { score: number }>;
  relevantShards?: Shard[];
  scenePrompt?: string;
  domainMix?: Record<string, number>;
  spatialHints?: SpatialHint;
  estimatedTokens?: number;
}
```

**원칙:**
1. `citations[]` 가 canonical. MOIM 은 이것만 본다.
2. `cite_key` 는 turn-local · opaque. score 내림차순으로 `c1`, `c2`, ... 순서. 정렬 시 `role` 우선순위 `anchor > user-pinned > retrieved > hint`, 동일 role 안에선 score 내림차순.
3. `content` 의 shard 는 원문 보존 (centroid 추출 금지, §14.5).
4. `label` · `spatialLabel` 은 DOSI 가 deterministic heuristic 으로 생성. R-I9/10 1차 방어선.
5. `role` 은 4 채널 인용 출처 구분용. DOSI 는 `retrieved`/`hint` 를 score threshold 로 자동 분류하고 `user-pinned` 는 `pinnedIds` 파라미터 기반 tag, `anchor` 는 관여하지 않는다 (MOIM 전담).

---

## 2. DOSI MCP tools

### 2.1 `dosi.resolve_context` (기존 확장)

```typescript
resolve_context(params: {
  query: string;                      // primary (MOIM 이 rewrite 한 주 variant)
  altQueries?: string[];              // rewriting variants (원본, 의역, entity, temporal)
  pinnedIds?: string[];               // 사용자 pin 한 shard/scene 의 Citation.id (이전 turn 에서 받은 것)
  topK?: number;                      // default 15
  options?: {
    includeSceneShards?: boolean;
    handoffMode?: 'gamma';            // default 'gamma' (검증된 설계, §14.4, 건들지 말 것)
    budgetMs?: number;                // default 5000
    retrievedThreshold?: number;      // default 0.5 — role='retrieved' cutoff
    hintThreshold?: number;           // default 0.25 — role='hint' cutoff (이하는 drop)
  };
}): Promise<ResolvedContext>
```

**DOSI 내부 처리:**
- `query` 로 seed retrieval (BM25 + embedding)
- `altQueries` 를 같은 pipeline 에 통과시켜 score 합산 (multi-query fusion)
- `gamma` handoff: seed 의 anchor scenes → scope → BM25 랭킹 → rerank
- `pinnedIds` 의 shard/scene 을 조회 → 해당 Citation 을 `role='user-pinned'`, `score=1.0`, `reason='사용자가 지정'` 으로 강제 포함 (retrieval score 와 무관하게 top)
- score threshold 로 나머지 결과를 `role='retrieved'` / `'hint'` 분류
- `citations[]` 생성 · role 우선 + score 순으로 cite_key 할당

### 2.2 `dosi.cite_memory` (신설 · lazy detail-on-demand)

```typescript
cite_memory(params: {
  id: string;                         // Citation.id (DOSI 내부 opaque id)
  include?: {
    ancestry?: boolean;               // full parent/child chain
    siblings?: boolean;               // 같은 scene 소속 shards
    fullContent?: boolean;            // resolveContext 에서 truncated 된 경우
  };
}): Promise<{
  citation: Citation;                 // same shape
  expanded?: {
    ancestry?: Citation[];            // chain 순서대로
    siblings?: Citation[];
    fullContent?: string;
  };
}>
```

**호출 조건:**
- 사용자 drill-down ("2번 더 자세히")
- MOIM 의 hallucination filter 가 ancestry 재검증 필요 시
- Multi-step reasoning 의 후속 sub-query 에서 특정 citation 재참조 시

**금지:**
- 매 turn 마다 eager 로 호출 (primary path 는 `resolve_context` 1회)

### 2.3 `dosi.store_memory` (기존, MOIM write scope 제한)

MOIM 의 DOSI 쓰기는 **`storeMemoryChunked` 경로만 허용**:

| 허용 | 금지 |
|---|---|
| `store_memory(content, query)` | `anchor_node_ids` 명시 지정 |
| | `add_node` 직접 호출 |
| | scene 수정 · district 재배치 |
| | embedding/spatial rebuild 강제 |

**Turn 저장 포맷**:
```
query:   <user message 원문>
content: "User: <user message>\nAssistant: <assistant message>"
```

**호출 방식**: async enqueue (blocking X). DOSI 가 debounce + chunked pipeline 으로 자체 처리.

---

## 3. Citation · marker system (A1 hybrid)

### 3.1 Prompt assembly (MOIM 담당)

LLM 에게 주는 prompt 구조 (2-section):

```
<system>
...
[근거 (Grounding)]
이 섹션의 shard 만 factual claim 의 근거로 사용할 것.
모든 factual claim 에 cite_key 를 대괄호로 붙일 것: [c1], [c2], ...

<shard cite_key="c1">...원문...</shard>
<shard cite_key="c2">...원문...</shard>

[맥락 배경 (Context)]
이 섹션의 scene 은 주변 맥락 이해용. 직접 인용하지 않아도 됨.
scene cite_key 는 필요 시 footnote 에만 등장 가능.

<scene cite_key="c3" covers="c1, c2">출근길 고민 맥락 · shard c1, c2 여기 속함</scene>
</system>
```

**LLM 지시 (system prompt 상):**
- "**factual claim 은 반드시 shard cite_key 만 사용.**"
- "citations 가 비어있으면 'related memory not found' 로 답하고 cite_key 금지."
- "존재하지 않는 cite_key 는 절대 만들지 말 것."

### 3.2 Marker rendering (MOIM 담당, streaming 지원)

1. LLM 이 inline `[c1]`, `[c2]` 를 본문에 찍으며 답변 생성.
2. MOIM token-stream 프로세서:
   - `[c_k]` 첫 등장 시 turn-local `[N]` 할당 (1, 2, 3... 순서).
   - 동일 `c_k` 재등장 시 같은 `[N]` 매핑 유지.
   - Stream 에 `[N]` 치환한 답변 emit.
3. Stream 종료 후 footnote 섹션 합성:

```
[1] 출근길 고민 맥락 (4월 13일) — "아침마다 9호선이 막혀서..."
[2] 회사 이직 상의 (3월 28일) — "B사 제안이 들어왔고..."
```

### 3.3 Citation faithfulness 검증 (MOIM deterministic)

Stream 종료 후:
- 답변 파싱 → 등장한 `c_k` 집합 `A`
- prompt 에 준 `c_k` 집합 `P`
- `A ⊆ P` 검증. 아닐 시 (= LLM 이 허위 cite_key 만들었을 때) **해당 claim 문장을 필터링** 또는 답변 거부.
- Ungrounded assertion 탐지: cite_key 없이 단정적 문장이 있는가 (regex 수준 1차, LLM judge 2차 옵션).

이 방식은 A1 hybrid 구조 덕분에 LLM judge 없이도 가능 — MVP 에서 비용·latency 최소.

---

## 4. Session state · write timing (A3)

### 4.1 Ownership — **Option B (DOSI authoritative + MOIM session cache)**

| 상태 | 소유 | 비고 |
|---|---|---|
| 대화 이력 (turn history) | **MOIM** (working memory · 휘발성) | |
| cite_key ↔ Citation.id mapping (turn-local) | **MOIM** | |
| anchor shard/scene 참조 | **MOIM 전담** | DOSI 는 anchor 개념 없음 |
| user-pinned shard/scene ID list | **MOIM** (세션 scope) | DOSI 에 `pinnedIds` 로 전달 |
| shardCache (Citation by id) | **MOIM** (TTL · capacity) | 세션 read-through cache |
| user preferences · 프로필 · 응결된 지식 | **DOSI** (shard · 장기) | |
| 저장 완료된 shard · scene · spatial | **DOSI** (authoritative) | immutable assumption |
| 현재 turn prompt 재료 | **MOIM** (휘발성) | |

**원칙**:
1. **DOSI 가 원본 저장소 (authoritative)**. 과거 shard/scene 은 무조건 DOSI 소유. MOIM 은 세션 내 재사용을 위한 read-through cache 만 유지.
2. **DOSI stateless** (세션 cache 없음). Cache 는 MOIM 의 working memory 레이어.
3. **Append-only 가정 (MVP)**: DOSI 는 이미 발행한 shard 의 content 를 mutate 하지 않는다. Consolidation/split 은 새 shard 생성 + 기존 shard 보존 (ancestry 링크). MOIM cache 가 stale 될 일 없음.

```typescript
// MOIM working memory (세션 단위)
interface WorkingMemory {
  turnHistory: Turn[];
  citeMap: Map<cite_key, Citation.id>;    // 현재 turn 의 marker 매핑
  anchor?: { type: 'shard' | 'scene'; id: string };  // MOIM 전담
  pinnedIds: Set<string>;                 // 사용자 pin 누적
  shardCache: {
    byId: Map<Citation.id, Citation>;
    ttl?: number;                          // default 30 min
    capacity?: number;                     // default 200 entries, LRU
  };
}
```

**Cache 전략:**
- Read-through: `resolve_context` 응답의 `citations[]` 을 `byId` 로 populate (write-through 아님, 자연 채움).
- Invalidation: append-only 가정으로 MVP 에선 TTL+capacity 만. v1.1 에서 `shardVersion` 또는 DOSI push notification 검토.
- Miss 시 `cite_memory(id)` 로 fetch.

**Future options** (v1.1+, 현재 MVP 범위 밖):
- DOSI 에 session cache TTL 도입 (multi-instance MOIM 환경에서 shared cache)
- MOIM 에 persistent 저장소 (redis/kv) 연결 (cross-session recall)
- `shardVersion` 기반 cache invalidation
- `dosi.is_relevant(query): score` lightweight probe — 세션 cache hit 전에 DOSI 에 싸게 pre-check (§9)

### 4.2 Write timing — aggressive + significance + async

```
turn 종료
  ↓
MOIM: significance 판단
  · 경량 heuristic (turn 길이, user 의 명시적 fact/선호/결정, assistant 의 새 inference)
  · 애매하면 LLM classifier 2차 (Haiku 급)
  ↓
저장 대상이면 → DOSI.store_memory 비동기 enqueue (blocking X)
  ↓
DOSI: storeMemoryChunked 경로 (debounce + chunk + scene 배정 + embedding)
  ↓
다음 turn 부터 retrieval 대상 포함
```

MVP 기조: **Aggressive default**. 노이즈는 DOSI scene clustering (findOrCreateScene 0.3 cutoff · §14.4) 이 1차 흡수, 장기적으로 H1 usage tracking 이 2차 감쇠.

---

## 5. Query rewriting · streaming · error handling (A4)

### 5.1 Query rewriting = MOIM 앞단 소유

- Haiku 급 1-shot rewrite 로 variants 생성:
  - 원본 유지
  - 의역 1~2 개
  - 핵심 entity 추출 ("저번 주 얘기한 B사" → "B사 이직 제안")
  - temporal normalization ("저번 주 월요일" → "2026-04-13")
- 실패/timeout 시 원본만 `resolve_context` 에 전달
- DOSI 는 `query` + `altQueries` 를 multi-query fusion 으로 1 round-trip 처리

### 5.2 Streaming = MVP 지원

- LLM 이 inline `[c_k]` 를 답변 본문에 찍음 (A1 hybrid 덕분에 자연 지원)
- MOIM token-stream 프로세서가 첫 등장마다 `c_k → [N]` 할당 + emit
- Footnote 는 stream 종료 시 delayed finalization
- Citation faithfulness 검증도 stream 종료 후 deterministic

### 5.3 Error handling — **Citation-less fallback 절대 금지** (§1 정체성 준수)

| 상황 | MOIM 반응 |
|---|---|
| `resolve_context` timeout/fail | 1회 retry (500ms) → 실패 시 "retrieval 실패로 답변 불가" |
| citations 빔 | "관련 기억 없음" — 일반 지식 답변 금지 |
| citations 있으나 score < threshold | "부분적으로 관련된 맥락만, 확신 있는 답 어려움" + citation 노출, 일반 지식 보강 금지 |
| DOSI structural miss (4 Q · BM25 fundamental) | 같은 처리. Ungrounded inference 금지. |
| `cite_memory` fail | drill-down 실패 안내, 답변 본체 유지 |
| LLM 답변 생성 fail | retry 1회, 실패 시 에러 메시지 |

**UX 완화책 (metric-neutral)**:
- "정보 없음" 시 clarification 유도 문구: "기억에서 이 질문에 답할 근거를 못 찾았어. 더 구체적으로 물어보거나, 관련 대화를 했던 시점을 알려줄 수 있어?"
- altQueries 의 부분 match 결과를 "nearest-context hint" 로 — 여전히 citation-based 범위 안

**Timeout budget (MVP):**
- `resolve_context`: 5s hard cap
- `cite_memory`: 2s
- MOIM LLM answer: 30s
- Total turn: 40s

---

## 6. Token budget · selection (A5)

### 6.1 기본 분배 (8k total)

```
System prompt + MOIM 지시:   ~500
Conversation history (recent N turns):  ~1000
[근거] shard citations:       ~5000
[맥락 배경] scene citations:  ~800
Reserved for LLM answer:      ~800
```

환경변수/config 로 조정 가능. 16k, 4k 프로파일도 허용.

### 6.2 Selection 로직 (MOIM prompt assembler)

1. `citations[]` 를 shard · scene 으로 분할
2. 각 카테고리 score 내림차순 정렬
3. shard 부터 token budget 채움 (`tokenEstimate` 합산)
4. 남은 budget 으로 scene 추가 (scene 은 label + summary 짧음)
5. **Dedup**: 같은 shardId 가 여러 scene 의 member 로 중복 → LLM prompt 에 원문은 한 번만
6. Scene 의 `content` 는 원문 반복 없이 label + "includes: [c_k,...]" 로 축약

### 6.3 검증 체크리스트 (Phase D)

- `relevantShards[]` vs `citations[]` drift: 모든 shard 가 citation 으로도 등장
- Token budget overflow 처리 (극단 케이스)
- Dedup correctness (같은 원문 두 번 주입 안 됨)
- R-I9/10 준수: 어떤 case 에서도 내부 id · district 코드 비노출

---

## 7. DOSI Phase III 구현 체크리스트

MOIM 이 이 스펙을 소비하기 위해 DOSI 가 구현해야 할 것:

### 7.1 Citation schema (§1)
- [ ] `ResolvedContext.citations[]` 필드 추가
- [ ] `cite_key` 생성 (turn-scope opaque, role 우선 + score 내림차순)
- [ ] **`role: 'anchor' | 'user-pinned' | 'retrieved' | 'hint'`** 필드 생성
  - `retrieved` / `hint` 는 score threshold 로 자동 분류 (default 0.5 / 0.25)
  - `user-pinned` 는 `pinnedIds` 파라미터 기반 tag
  - `anchor` 는 **비관여** (MOIM 전담, DOSI 는 채우지 않음)
- [ ] `label` 자연어 생성 (heuristic: summary 간결화 / first-sentence + date)
- [ ] `spatialLabel` 자연어 생성 (내부 id 금지)
- [ ] `content`: shard 원문 보존 (centroid 추출 금지, §14.5)
- [ ] `ancestry` 1-hop default, `cite_memory` 로 full chain

### 7.2 MCP tools (§2)
- [ ] `dosi.cite_memory` 신설 (§2.2) — lazy detail-on-demand
- [ ] `dosi.resolve_context` 파라미터 확장:
  - [ ] `altQueries?: string[]` (multi-query fusion)
  - [ ] **`pinnedIds?: string[]`** — 지정된 shard/scene 을 강제로 `role='user-pinned'` · `score=1.0` 으로 citations 상위에 포함
  - [ ] `budgetMs?: number`
  - [ ] `retrievedThreshold?` / `hintThreshold?` (role 분류 cutoff)
- [ ] `dosi.store_memory` async enqueue 보장 — MOIM 이 blocking 없이 호출해도 DOSI 가 debounce + chunked pipeline 으로 자체 처리

### 7.3 Append-only 계약 (§4)
- [ ] **Shard content 는 immutable**. 한 번 발행된 Citation.id 의 content 는 바뀌지 않음 (MOIM session cache coherency 보호).
- [ ] Consolidation/split 은 **새 shard 발행 + 기존 shard 보존 + ancestry 링크**. 기존 id 삭제 금지.
- [ ] v1.1 시 `shardVersion` 필드 검토 (현재 MVP 는 무시).

### 7.4 Multi-query fusion (§2.1)
- [ ] `query` + `altQueries` 를 같은 retrieval pipeline 통과
- [ ] Fusion scoring: sum/max/weighted — Phase III 세션에서 구체안 결정 (§9)
- [ ] 1 round-trip 유지 (MOIM 이 한 번에 던짐)

### 7.5 사용자 노출 안전성
- [ ] R-I9/10 1차 방어선 (모든 사용자 노출 필드 자연어 검증)
- [ ] 내부 opaque `id` · district code · scene internal hash 가 `label` · `spatialLabel` · `reason` 어디에도 leak 금지
- [ ] `cite_memory` 응답에도 동일 필터 적용

### 7.6 (참고) DOSI 가 하지 않는 것
- anchor 관리 · 선정 (MOIM 전담)
- 대화 history · turn-local cite_key mapping (MOIM 전담)
- session cache · TTL (MVP 에서 DOSI stateless 유지)
- LLM 호출 · 답변 생성 · query rewriting (모두 MOIM)
- marker `[N]` 렌더링 · footnote 합성 (MOIM)
- significance 판단 (MOIM — DOSI 는 enqueue 받으면 저장)

---

## 7.A DOSI 세션 전달용 짧은 안내 (복사해서 쓸 수 있는 블록)

```
MOIM ↔ DOSI Phase III 인터페이스가 합의됐어. Phase III 구현 시 다음을 준수:

1. ResolvedContext.citations[] 가 canonical. matchedNodes/relevantShards/scenePrompt
   는 v0.9 backward-compat 용이지 MOIM 이 소비하는 경로 아니야.

2. Citation 에 role 필드 추가 (4 채널):
   · anchor       : DOSI 비관여 (MOIM 전담, 채우지 마)
   · user-pinned  : resolve_context 의 pinnedIds 로 들어오면 강제로 score=1.0, reason='사용자가 지정'
   · retrieved    : 자동 retrieval · score ≥ retrievedThreshold (default 0.5)
   · hint         : 자동 retrieval · hintThreshold ≤ score < retrievedThreshold (default 0.25)
   threshold 미만은 citations 에 포함 X.

3. cite_key 정렬: role 우선순위 (anchor > user-pinned > retrieved > hint),
   동일 role 안에선 score 내림차순으로 c1, c2, ...

4. resolve_context 파라미터 추가:
   · altQueries?: string[]       — MOIM 이 rewrite 한 variants, multi-query fusion
   · pinnedIds?: string[]        — 사용자 pin (이전 turn 의 Citation.id) 강제 포함
   · budgetMs?: number           — default 5000
   · retrievedThreshold? / hintThreshold? — role 분류 cutoff (default 0.5 / 0.25)

5. cite_memory(id, include) MCP tool 신설 — lazy detail-on-demand.
   ancestry / siblings / fullContent 옵션. 매 turn eager 호출 금지.

6. Shard append-only 계약 (MVP):
   · 발행된 Citation.id 의 content mutate 금지
   · consolidation/split 은 새 shard 발행 + ancestry 링크, 기존 id 삭제 금지
   · MOIM 세션 cache 의 coherency 가 이 계약에 의존
   · shardVersion 은 v1.1 검토

7. store_memory 는 async enqueue 경로 보장. MOIM 은 turn 끝에 blocking 없이 던지고
   빠지는 게 기본. storeMemoryChunked 만 쓰고 anchor_node_ids / add_node 직접 호출 X.

8. R-I9/10: citation 의 label · spatialLabel · reason 에 내부 id · district code ·
   scene hash 가 leak 되면 안 됨. DOSI 가 1차 방어선.

9. 검증된 default 는 건들지 말 것 (CROSS-SESSION-NOTE 참조):
   · handoffMode='gamma' default
   · scenePropagation='off' default
   · districtMode='off' default
   · buildSceneNetwork cutoff 0.10
   · findOrCreateScene cutoff 0.3

10. (요청 · Phase III+ 검토) dosi.is_relevant(query): score lightweight probe —
    MOIM 이 full resolve_context 없이 "이 query 가 memory 에 있을 법한가" 싸게 pre-check.
    MVP 필수 아님. 구현 가능 시 MOIM 의 router 성능에 크게 기여.

역할 요약:
  DOSI = 공간 구조 장기 기억 + retrieval + Citation 발행 (authoritative 저장소)
  MOIM = 활성 추론 + session working memory + LLM 답변 + marker 렌더
        + significance 판단 + anchor 관리 + user-pin 관리
  경계는 HANDOFF.md §0.5 · INTERFACE-SPEC.md §4.1.

측정 경고: DOSI 만 바꿨는데 QA accuracy 만 변하고 hit@k 변화 없으면
MOIM/LLM variance. diagnose-retrieval-quality.ts 로 먼저 hit@k 확인 후 판단.
```

---

## 8. MOIM Phase B 구현 체크리스트 (이 인터페이스 소비)

- [ ] Query router + rewriter (LLM 1-shot · Haiku 급)
- [ ] DOSI MCP client (`resolve_context`, `cite_memory`, `store_memory`)
- [ ] Prompt assembler (2-section, cite_key injection, token budget enforcement)
- [ ] LLM orchestration (backbone 선택 · MVP 는 Claude Sonnet 4.6 추정)
- [ ] Streaming token processor (`c_k → [N]` on-the-fly)
- [ ] Footnote renderer (delayed finalization)
- [ ] Citation faithfulness checker (deterministic)
- [ ] Error handling & fallback (citation-less 금지)
- [ ] Working memory (turn history, cite_key mapping)
- [ ] Significance gate + store_memory enqueuer

---

## 9. 열린 질문 (다음 세션)

### DOSI 에 전달
- 실제 cite_key 할당 규칙 (score 내림차순 OK? 다른 정렬 기준 제안 있나)
- `altQueries` fusion 의 scoring 방식 (sum? max? weighted?)
- `label` heuristic 의 구체안 (summary 몇 자 잘라? first-sentence 몇 token?)
- `storeMemoryChunked` 의 "user+assistant pair" 포맷이 DOSI 의 chunker 와 어떻게 상호작용하는지 검증 필요
- R-I9/10 의 citation field 별 체크리스트
- **(MOIM 요청) `is_relevant(query): score` lightweight probe** — MOIM classifier 가 full `resolve_context` 없이 "이 query 가 memory 에 있을 법한가" 싸게 pre-check 할 수 있는 엔드포인트. Phase III+ 검토.

### MOIM 내부 (Phase B 세션)
- LLM backbone 선택 (Sonnet 4.6 vs Haiku 4.5 vs 혼합)
- Query rewriter prompt 설계
- Significance heuristic 의 구체안
- Hallucination filter 의 LLM judge fallback 필요성
- Working memory 저장소 (in-memory? persistent?)

### Phase C 이후
- Tool orchestration (외부 MCP 호출)
- Multi-step reasoning (sub-query 분해)
- Multi-modal input (이미지/파일)
- Citation 시각화 (map view, graph view · MUNGI 쪽과 합의)

---

## 10. 변경 로그

| 날짜 | 결정 | 근거 |
|---|---|---|
| 2026-04-19 | Phase A 합의안 초안 | A1-A5 결정 |
| 2026-04-19 | §1 Citation.role 4 채널 추가, §2.1 pinnedIds/threshold 파라미터 추가, §4 Option B (DOSI authoritative + MOIM session cache · append-only 계약) 확정, §7 DOSI Phase III 체크리스트 세분화 + §7.A 세션 전달 블록 신설 | B3 context assembler 설계 중 확인한 4 채널 인용 구조 / 저장소 분리 결정 반영 |
