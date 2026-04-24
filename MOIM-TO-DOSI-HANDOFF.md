# MOIM → DOSI 전달: Phase III 에서 DOSI 가 해야 할 역할

> 2026-04-19 · MOIM 설계 세션 (Phase A 합의 완료 · Phase B 진행 중) 에서 작성.
> 짝 문서: `MOIM-INTERFACE-SPEC.md` (전체 스펙), `HANDOFF.md §0.5`, `CROSS-SESSION-NOTE.md`.
> 대상: DOSI 개선 작업하는 다른 세션/에이전트.
>
> **읽는 순서**: §0 → §1 → §12 (v0.1.5 · 2026-04-20) → §13 (v0.1.7 · 2026-04-24). §11 (v0.1.4) 은 **과거 기록** — §12 가 소급 정정. §12 는 여전히 유효하며 §13 은 **추가** (replacement 아님).

---

## 0. 먼저 이거부터

MOIM (활성 추론·citation·답변 생성) 설계가 Phase A 에서 인터페이스까지 합의됐어.
이 문서는 **DOSI Phase III 가 무엇을 지키고 / 무엇을 새로 만들고 / 무엇을 건드리지 말아야 하는지** 만 추렸어.
전체 상세 스펙이 필요하면 `MOIM-INTERFACE-SPEC.md` 참조.

역할 경계는 그대로:
- **DOSI** = 공간 구조 장기 기억 + retrieval + Citation 발행 (authoritative 저장소)
- **MOIM** = 활성 추론 + session working memory + LLM 답변 + marker 렌더 + significance 판단 + anchor 관리 + user-pin 관리

---

## 1. 짧은 안내 (복사해서 바로 쓸 수 있음)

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

측정 경고: DOSI 만 바꿨는데 QA accuracy 만 변하고 hit@k 변화 없으면
MOIM/LLM variance. diagnose-retrieval-quality.ts 로 먼저 hit@k 확인 후 판단.
```

---

## 2. DOSI 가 새로 만드는 것

### 2.1 `Citation` 타입 · `ResolvedContext.citations[]`

```typescript
interface Citation {
  type: 'shard' | 'scene';
  id: string;                   // DOSI 내부 opaque id

  cite_key: string;             // 'c1', 'c2', ... (role 우선 + score 내림차순)

  role: 'anchor' | 'user-pinned' | 'retrieved' | 'hint';
  // anchor       : MOIM 전담. DOSI 는 이 role 을 절대 생성하지 않음.
  // user-pinned  : pinnedIds 파라미터에 들어온 id → score=1.0, reason='사용자가 지정'
  // retrieved    : 자동 retrieval · score ≥ retrievedThreshold (default 0.5)
  // hint         : 자동 retrieval · hintThreshold ≤ score < retrievedThreshold (default 0.25)

  content: string;              // shard: 원문 / scene: label + 1-2문장 summary + "includes: [c_k,...]"
  shardIds: string[];
  tokenEstimate: number;

  score: number;                // 0~1
  reason: string;               // 자연어 근거

  label: string;                // DOSI heuristic 자연화 (e.g. "4월 13일 대화: '...'")
  spatialLabel?: string;        // 자연어 only ("일상/출근 영역"). 내부 district id 금지

  ancestry?: {
    parentIds: string[];        // opaque · 사용자 노출 X
    depth: number;              // default 1, full 은 cite_memory 요청 시
  };

  createdAt: number;
}
```

원본은 `MOIM-INTERFACE-SPEC.md §1` 이 canonical. 변경 필요 시 MOIM 세션과 합의.

### 2.2 `dosi.resolve_context` 파라미터 확장

```typescript
resolve_context(params: {
  query: string;
  altQueries?: string[];              // multi-query fusion
  pinnedIds?: string[];               // 사용자 pin (이전 turn 의 Citation.id 누적)
  topK?: number;                      // default 15
  options?: {
    includeSceneShards?: boolean;
    handoffMode?: 'gamma';            // default 'gamma' · 건들지 말 것
    budgetMs?: number;                // default 5000
    retrievedThreshold?: number;      // default 0.5
    hintThreshold?: number;           // default 0.25
  };
}): Promise<ResolvedContext>
```

**처리 순서:**
1. `query` + `altQueries` multi-query fusion (같은 pipeline, 1 round-trip)
2. `pinnedIds` 의 shard/scene 조회 → `role='user-pinned'`, `score=1.0` 강제 삽입
3. Fusion 결과를 threshold 로 `retrieved` / `hint` 분류, 그 아래는 drop
4. cite_key 발급 (role 우선, 동일 role 내 score 내림차순)
5. label / spatialLabel heuristic 생성

### 2.3 `dosi.cite_memory` 신설 (lazy)

```typescript
cite_memory(params: {
  id: string;
  include?: {
    ancestry?: boolean;
    siblings?: boolean;
    fullContent?: boolean;
  };
}): Promise<{
  citation: Citation;
  expanded?: {
    ancestry?: Citation[];
    siblings?: Citation[];
    fullContent?: string;
  };
}>
```

사용 시점: 사용자 drill-down · MOIM faithfulness gate 의 ancestry 재검증 · multi-step sub-query.
**금지**: 매 turn eager 호출.

---

## 3. DOSI 가 바꾸지 않는 것 (계약)

### 3.1 Append-only 계약 (MVP 의 핵심 전제)

- 발행된 `Citation.id` 의 `content` **절대 mutate 금지**.
- Consolidation / split 은 **새 shard 발행 + ancestry 링크 + 기존 shard 보존**.
- 기존 id 삭제/재할당 금지.
- 이 계약이 있어야 MOIM 세션 cache 가 안전. 깨지면 stale read → hallucination 재발.
- v1.1 에서 `shardVersion` 필드 도입 검토. MVP 에선 무시.

### 3.2 검증된 default (건들지 말 것)

```
handoffMode='gamma' default        ← §14.4
scenePropagation='off' default     ← propagation 은 노이즈 (CROSS-SESSION-NOTE §B)
districtMode='off' default         ← 현 데이터에서 dead path
buildSceneNetwork cutoff 0.10      ← adjacency 기준
findOrCreateScene cutoff 0.3       ← scene formation (§14.4)
```

### 3.3 R-I9/10 1차 방어선

Citation 의 `label` · `spatialLabel` · `reason` 어디에도 아래가 leak 되면 안 됨:
- 내부 opaque `id`
- district code · scene internal hash
- 기타 DOSI 내부 구조 코드

`cite_memory` 응답에도 동일 필터 적용.

---

## 4. DOSI 가 하지 않는 것 (MOIM 담당)

- **anchor 관리 · 선정** (MOIM working memory 전담, DOSI 는 `role='anchor'` 를 생성하지 않음)
- **대화 history · turn-local cite_key ↔ id mapping** (MOIM session scope)
- **session cache · TTL** (MVP 에서 DOSI stateless. Cache 는 MOIM 의 `shardCache`)
- **LLM 호출 · 답변 생성 · query rewriting** (MOIM 앞단)
- **marker `[N]` 렌더링 · footnote 합성** (MOIM streaming processor)
- **significance 판단** (MOIM. DOSI 는 enqueue 받으면 저장만)
- **citation faithfulness 검증** (MOIM deterministic)

---

## 5. store_memory 계약 재확인

MOIM 의 DOSI 쓰기는 **`storeMemoryChunked` 경로만 허용**:

| 허용 | 금지 |
|---|---|
| `store_memory(content, query)` | `anchor_node_ids` 명시 지정 |
| async enqueue (blocking X) | `add_node` 직접 호출 |
| | scene 수정 · district 재배치 |
| | embedding/spatial rebuild 강제 |

**Turn 저장 포맷:**
```
query:   <user message 원문>
content: "User: <user message>\nAssistant: <assistant message>"
```

DOSI 는 debounce + chunked pipeline 으로 자체 처리. 다음 turn 부터 retrieval 대상 포함.

---

## 6. 제안 (MOIM 쪽에서 요청한 항목)

### 6.1 `dosi.is_relevant(query): score` lightweight probe

MOIM 의 intent classifier / router 가 full `resolve_context` 를 돌리기 전에 싸게 pre-check 하는 엔드포인트.

- Input: query string
- Output: 0~1 score (대략 top-1 retrieval score 에 준하는 값)
- 목표 latency: 100ms 이하 (BM25 seed 만 돌리고 embedding/rerank skip)
- 효과: MOIM 이 retrieval 없이도 되는 turn (단순 인사 · 메타 질문) 에서 DOSI round-trip 생략

MVP 필수는 아님. Phase III 후반 ~ Phase IV 에서 구현 검토 요청.

### 6.2 Fusion scoring 방식 결정

`query` + `altQueries` 의 multi-query fusion 에서:
- sum
- max
- weighted (primary 가중치 큼)

중 어느 쪽으로 갈지 Phase III 세션에서 결정 후 MOIM 에 공유. MOIM 의 rewriter 에서 "이 alt 가 얼마나 primary 와 달라도 되나" 의 기준이 됨.

---

## 7. 측정 · 검증 주의 (기존 CROSS-SESSION-NOTE 강화)

Phase III 변경 후 검증 순서는 기존 원칙 그대로:

1. `diagnose-retrieval-quality.ts` 실행 (LLM 없이 순수 retrieval)
2. hit@k / MRR 변화 확인 (baseline 대비)
3. 그 다음 QA ablation (LLM 포함)
4. QA delta 가 hit@k delta 로 설명되는지 확인

**새로 추가할 지표 (MOIM 합의):**
- Citation faithfulness rate: LLM 답변에 등장한 `c_k` 중 prompt 에 없는 것이 0 이어야 함 (deterministic)
- Ungrounded assertion rate: `c_k` 없이 단정적 문장 비율
- 이 둘은 MOIM 책임이지만, DOSI 의 `citations[]` quality (label 적절성, reason 정확성) 가 직접 영향

---

## 8. 공동 작업 체크리스트 (기존 CROSS-SESSION-NOTE 확장)

- [ ] `Citation.role` 스키마 구현 전에 MOIM 세션과 threshold default 재합의
- [ ] `pinnedIds` 파라미터 추가 시 backward compat (파라미터 없으면 기존 동작)
- [ ] `cite_memory` 신설 전에 interface 샘플 응답 MOIM 과 교차 검증
- [ ] Append-only 계약 위반 가능 경로 (consolidation / GC / migration) 감사
- [ ] R-I9/10 leak 감사 루틴 테스트 추가 (label/spatialLabel 자동 검증)
- [ ] `is_relevant` probe 는 MVP 밖이지만 feasibility 검토 결과를 MOIM 에 공유
- [ ] types.ts 변경은 storage 스키마 migration 고려 (기존 CROSS-SESSION-NOTE 원칙 유지)

---

## 9. 질문 · 미정 (MOIM 쪽에 돌려줄 것)

DOSI 세션에서 구현하다가 아래가 애매하면 MOIM 세션에 문의:

1. `cite_key` 정렬에서 anchor/user-pinned 안에 여러 개 있을 때 내부 정렬은? (score 동률 시 tie-breaker)
2. `pinnedIds` 에 존재하지 않는 id 가 들어왔을 때: skip vs error?
3. scene citation 의 `content` 포맷 — "includes: [c_k, ...]" 의 c_k 는 같은 응답에 포함된 shard 의 cite_key 로 한정되어야 함. 포함 안 된 shard 를 가리키면 dangling reference. DOSI 가 자체 필터링할 것인가 MOIM 이 post-process 할 것인가?
4. `ancestry.depth=1` 이 정확히 무엇을 의미? parent only / sibling 포함 / scene 소속? (기본 정의 MOIM 과 합의)

---

## 10. 관련 문서 map

- `MOIM-INTERFACE-SPEC.md` — 전체 스펙 (이 문서의 원본)
- `MOIM-DESIGN-PROMPT.md` — MOIM 설계 세션 시작점
- `HANDOFF.md §0.5` — DOSI ↔ MOIM 역할 경계 정의
- `CROSS-SESSION-NOTE.md` — DOSI 내부 측정 주의 · 죽은 경로 목록
- `ARCHITECTURE.md §14~§14.6, §15` — scene/shard/ranking 정체성

---

## 11. v0.1.4 supplement · Rewriter ↔ DOSI 병렬 resolve 계약 (2026-04-20)

> MOIM v0.1.4 에서 `handleTurn` 이 rewriter 와 primary DOSI 호출을 `Promise.all` 로 동시 발사하고, rewriter 가 변형 query 를 내놓으면 남은 budget 안에서 refine `resolve_context` 를 추가로 발사한 뒤 두 `ResolvedContext` 를 MOIM 측에서 `mergeResolutions` 로 dedup 병합하는 구조로 바뀌었음. "hint" 채널의 설계 의도 (병렬 변형 경로) 를 실제 코드로 반영한 결과.
>
> 이로 인해 **DOSI 가 받는 호출 패턴**이 달라짐. §2.2 를 완전히 교체하는 건 아니고 **추가 전제** 만 이 절에 정리. 구현 쪽 질문/재합의 필요하면 §11.6 참고.
>
> 근거 · 검증: `moim/src/moim.ts` · `moim/test/scenarios.test.ts` S21 · `moim/GAP-REPORT.md` §4.2.

### 11.1 호출 패턴 — turn 당 최대 2 회

MVP 기준, 한 user turn 당 `resolve_context` 가 최대 2 회 호출될 수 있음.

```
[primary]  query = userMessage,           altQueries = (caller 명시 override 만)
[refine ]  query = rewriter.primary,      altQueries = rewriter.altQueries   ← optional
```

- `primary` 는 항상 발사 (MOIM 이 원본 query 를 버리지 않는 원칙 그대로).
- `refine` 은 rewriter 가 성공하고 `rewrite.primary !== userMessage` 또는 `rewrite.altQueries.length > 0` 일 때만.
- 두 호출은 **병렬**로 발사되지 않음 — primary 가 먼저, rewriter 완료 후 refine. 다만 rewriter 는 primary 와 병렬이므로 refine 은 primary 완료 시점 이후가 됨.
- `budgetMs` 는 두 호출 **합산**에 대한 MOIM 측 hard-cap. refine 은 `budgetMs - elapsed` 로 줄어든 상태로 호출됨.

**DOSI 측 영향:**
- Rate limit / concurrency 설계 시 "1 user turn = 1 RPC" 가정을 **2 RPC** 로 상향.
- 캐시를 한다면 per-call basis 로 key 잡아도 되고, primary+refine 조합을 cross-call 캐시 key 로 묶어도 됨 (MOIM 은 둘이 다른 query 로 나갈 걸로 전제).

### 11.2 cite_key 발급 — per-call 유일성만 보장

기존 §2.1 · §9-1 의 "cite_key 정렬 + tie-breaker" 논의는 **호출 1 건 안에서만** 유효.

- MOIM 은 `mergeResolutions` 에서 병합 후 `cite_key` 를 **c1, c2, ...** 로 **재발급**함.
- 따라서 DOSI 는 같은 user turn 내 primary↔refine 사이에 cite_key 겹침 / 일관성 / cross-call 매핑 을 **신경 쓸 필요 없음**.
- §9-1 (anchor/user-pinned 안 tie-breaker) 는 여전히 의미 있지만, 우선순위 낮음.

### 11.3 Fusion scoring 경계 재정의 (§6.2 후속)

§6.2 에 "sum / max / weighted 중 선택" 이 미정으로 남아있었음. v0.1.4 에서 경계가 명확해짐:

| 범위 | 책임 |
|---|---|
| **1 호출 내부** `query` + `altQueries` multi-query fusion | **DOSI** 가 자체 판단 (sum/max/weighted — DOSI 실험 자유) |
| **cross-call** primary 결과 ↔ refine 결과 병합 | **MOIM** 이 책임 · `mergeResolutions` 가 수행 |

**결과**: DOSI 는 cross-request 기억 / cross-call re-scoring / primary↔refine 점수 정규화 같은 걸 **설계하지 않아도 됨**. 한 호출 안에서만 일관된 score 스케일이면 충분.

### 11.4 `supersededIds` — 두 call 일관성 요건

- primary 와 refine 각각 `supersededIds` 를 내려줄 수 있음. MOIM 은 양쪽을 concat 해서 `WorkingMemory.evict(...)` 호출.
- **요건**: 같은 user turn 안에서, primary 가 active 로 내려준 id 를 refine 이 `supersededIds` 로 내려보내지 않아야 함 (의미론적 일관성 · MOIM 이 방금 ingest 한 걸 같은 turn 에 evict 하는 모순 방지).
- 역방향 — refine 이 active 로 내린 id 를 primary 에서 `supersededIds` 로 내린 경우 — 도 금지 (MOIM 은 evict 를 ingest 전에 수행하지만, 두 call 결과가 섞이면 race).
- 실무 처리: DOSI 가 user turn 레벨의 transactional snapshot 을 쓰거나, consolidation/split event 를 turn 경계 밖에서만 일으키도록 스케줄.

### 11.5 `is_relevant` probe (§6.1) 우선순위 조정

§6.1 의 경량 probe 효용이 v0.1.4 에서 낮아짐:
- MOIM 은 이제 **항상** primary 를 발사함 (rewriter 와 병렬). rewriter 결과를 기다려 refine 여부만 결정.
- 즉 "DOSI round-trip 자체를 생략" 하고 싶던 원래 목적(메타/인사 turn 에서의 절약)은 **MOIM 앞단의 intent classifier** 가 더 정확하게 가리는 쪽이 맞음.
- §6.1 은 여전히 의미 있지만 **Phase IV 이후로 미룸**. DOSI 가 이 분기에 시간 쓸 필요 없음.

### 11.6 DOSI → MOIM 돌려줄 질문 (이번 supplement 추가분)

구현하다가 아래가 애매하면 MOIM 세션에 문의:

1. **refine 을 "아예 안 받고 싶은" 옵션** 이 DOSI 에 필요한가? — 현재 MOIM 은 남은 budget < 100ms 이면 refine 생략. 그보다 적극적인 "DOSI 가 refine 을 거부" 가 필요하면 옵션 하나 추가 (e.g. `options.acceptRefine=false`). MVP 에서 불필요하면 도입 안 함.
2. **`altQueries` 개수 상한** — MOIM 쪽 `MockRewriter` 는 최대 3 개. DOSI 가 한 호출에서 안전히 처리 가능한 개수 상한이 있으면 알려줘 (MOIM 이 rewriter output 을 truncate 해서 보냄).
3. **같은 userMessage 가 primary + refine 양쪽에 등장하는 경우** — rewriter 가 "의미는 같지만 표현만 바꾼" primary 를 내놓으면 두 호출 결과가 거의 똑같을 수 있음. DOSI 측에서 중복 검출해 early-return (e.g. 같은 query hash) 하는 편이 좋을지, 아니면 그냥 두 번 다 돌려도 되는 비용인지 DOSI 측 실측 후 공유 요청.
4. **supersededIds transactional 보장** — §11.4 의 "같은 turn 동안 primary↔refine 일관성" 을 DOSI 가 실제로 보장 가능한 설계인지 확인. 어려우면 MOIM 쪽이 교집합만 취하도록 merge 로직 조정 가능.

### 11.7 MOIM 쪽 구현 상태 (DOSI 가 확인할 필요 없음)

- `src/moim.ts` — `handleTurn` 재구성 · `mergeResolutions` export.
- `test/scenarios.test.ts` S21 — primary + refine 2 회 호출 · merge dedup · role 충돌 시 user-pinned 우선.
- `GAP-REPORT.md` §4.2 — 배경 / 구현 / 검증 / latency 기대치.
- 235 assertion 전부 pass · mutation 6/6 · assembler p95 < 1ms @ 1000 shard.

> **§12 로 소급 정정**: 아래 §12 (v0.1.5 · 2026-04-20) 에서 **2-call 구조 자체를 해체**함. §11 은 v0.1.4 의 계약으로 **과거 기록**. 지금 유효한 계약은 §12.

---

## 12. v0.1.5 supplement · 단일 resolveContext · 레이어드 마중물 (2026-04-20)

> MOIM v0.1.5 에서 v0.1.4 의 "primary + refine" 2-call 구조를 **해체**함. 배경: DOSI 가 시 > 구 > 거리 > 노드 > shard 의 위계적 주소체계라는 점을 다시 확인하면서, 같은 의도로 2 번 쿼리하는 건 중복이고 variants-union 은 DOSI 내부가 `altQueries` 로 이미 처리한다는 판단. MOIM 쪽에는 대신 세션 스코프의 얕은 마중물 레이어 (L0 Turn · L1 Session) 를 두고, MOIM 이 write-path 주체로서 DOSI 응답을 read-through ingest 한다.
>
> 근거 · 검증: `moim/src/moim.ts` · `moim/src/turn-prime.ts` · `moim/src/working-memory.ts` (header) · `moim/test/scenarios.test.ts` S14/S21 · `moim/GAP-REPORT.md` §4.3.

### 12.1 호출 패턴 — turn 당 **1 회**

```
[single]  query      = userMessage
          altQueries = [rewriter.primary (≠원본), ...rewriter.altQueries,
                         ...(caller override altQueries)]
          pinnedIds  = 세션 누적 pinnedIds
          options    = { retrievedThreshold, hintThreshold, budgetMs,
                         handoffMode, includeSceneShards: false }
```

- primary vs refine 구분 **없음**. rewriter 변형들은 모두 `altQueries` 에 병합해서 **같은 한 번의 호출**로 보냄.
- rewriter 는 DOSI 호출 **전**에 sequential 로 실행 (budget `min(800ms, dosiBudgetMs/6)`). 실패/타임아웃 시 `altQueries` 없이 원본 query 단일 호출.
- caller 가 `input.altQueries` 를 직접 넘기면 rewriter 를 건너뛰고 caller 값 사용 (override 우선).

**DOSI 측 영향:**
- Rate limit / concurrency 설계: "1 user turn = **1 RPC**" 로 **복귀** (v0.1.4 에서 상향했던 "2 RPC" 는 철회).
- `altQueries` multi-query fusion 은 DOSI 내부 책임 그대로. §11.3 의 경계는 유효 — "1 호출 내 fusion 은 DOSI, cross-call merge 는 MOIM" 이었는데, cross-call 이 사라졌으므로 **fusion 전부 DOSI** 가 됐을 뿐.

### 12.2 cite_key 발급 — §2.1 · §9-1 본 계약으로 복귀

`mergeResolutions` 는 hot-path 에서 사라짐. MOIM 은 DOSI 가 1 호출 안에서 발급한 `cite_key` 를 **그대로 사용**한다 (재발급 없음).

- DOSI 는 role 우선순위 (`anchor > user-pinned > retrieved > hint`) + 동 role 안 score 내림차순 → `c1, c2, ...` 로 발급하면 끝.
- §9-1 의 tie-breaker (동일 role · 동일 score) 는 이제 **실제로** 중요 (MOIM 이 후처리 재발급을 하지 않으므로 그대로 UI 에 나감). 결정 요청.
- `mergeResolutions` 자체는 외부 소비자 편의 / 테스트 용도로 MOIM 이 export 만 유지. DOSI 와의 프로토콜과 무관.

### 12.3 `supersededIds` — 단일 호출 일관성만 유지

§11.4 의 "primary ↔ refine 간 transactional 일관성" 요건은 **해제**. 이제 한 호출 안에서만 일관되면 됨:

- 같은 응답의 `citations[]` 에 active 로 내려준 id 를 같은 응답의 `supersededIds` 로 내리지 말 것. (한 호출 내부의 trivial 조건, 어렵지 않음.)
- cross-turn 일관성 (previous turn 에 ingest 한 id 를 이번 turn 에 superseded 로 내리는 경우) 은 정상. MOIM 이 L1 shardCache 에서 evict.

### 12.4 `is_relevant` probe (§6.1) — **유효로 복귀** 검토 가치

§11.5 에서 낮췄던 우선순위를 재조정. 이제 "DOSI round-trip 1 회" 만 남았으므로 probe 로 이 1 회를 건너뛸 수 있다면 메타/인사 턴의 절약 효과가 다시 커짐.

- 여전히 MVP 필수는 아니지만, §6.1 의 우선순위를 **Phase III 후반 검토** 로 다시 올리는 쪽 제안.
- 대안: MOIM 앞단 intent classifier (significance heuristic 의 역 — "DOSI 를 때릴 가치 있는 턴인가") 를 MOIM 쪽에서 키우는 방향도 병행 검토.

### 12.5 DOSI 가 추가로 신경 써야 할 것 — **없음**

v0.1.4 supplement (§11) 가 요구하던 신규 전제들 중:
- ✗ turn 당 2 RPC 가정 → 1 RPC 로 복귀 (§12.1)
- ✗ cross-call cite_key 중복 허용 → 단일 호출 cite_key 가 그대로 유효 (§12.2)
- ✗ primary↔refine supersededIds transactional → 해제 (§12.3)
- ✗ refine-거부 옵션 / 중복 query hash 대응 (§11.6 Q1/Q3) → 불필요

남아있는 유효한 것은:
- §11.3 의 "1 호출 내 multi-query fusion 은 DOSI 책임" — 그대로.
- §11.6 Q2 `altQueries` 개수 상한 — 여전히 유효. MOIM 현재 rewriter 는 max 3 개 variants (+ rewrite.primary = 총 4 개) 보냄. DOSI 측 실용 상한 공유 요청.
- §11.6 Q4 `supersededIds` transactional 은 §12.3 으로 약화 (단일 호출 내부만).

### 12.6 MOIM 쪽 레이어드 마중물 (DOSI 는 **알 필요 없음**, 맥락만)

MOIM 이 내부에서 세션 스코프 얕은 캐시를 층으로 둔다. DOSI 의 영역을 침범하지 않는 순수 MOIM-side 구조:

```
L0 TurnPrime      (이번 턴) — turn-prime.ts
L1 WorkingMemory  (이번 세션) — working-memory.ts
L2 Recent         (최근 N일) — 미구현 (v0.1.7+)
L3 Anchor         (무기한 pinned) — 미구현 (v0.1.7+)

↓ 그 아래 DOSI 주소체계 — 진실 원천, 무경계 누적
```

- MOIM 은 각 레이어의 마중물에 데이터를 **붓는 쪽** (write-path 주체).
- DOSI 응답의 `citations[]` 는 L0 (현재 turn) + L1 (세션 shardCache) 에 read-through ingest 됨.
- 세션 체크포인트 종료 시 L1 → DOSI `store_memory` flush 계획 (v0.1.6+). 지금은 현재 MOIM 의 heuristic-gated `store_memory` 호출 (§3.1) 이 이 역할을 축약해 수행하고 있음 — DOSI 측 계약 변화 없음.

### 12.7 DOSI → MOIM 돌려줄 질문 (이번 supplement · 현재 유효분)

1. (§11.6 Q2 재확인) `altQueries` 개수 상한 — 현재 MOIM 은 `rewrite.primary + alt[0~2]` = 최대 **4 개** 병합본 발송. DOSI 가 한 호출에서 안전히 처리 가능한 상한 공유 요청.
2. (§9-1 재확인) 동일 role · 동일 score tie-breaker 결정 — MOIM 이 재발급을 안 하므로 이제 그대로 UI 에 나간다. 추천 순서 하나 확정 요청 (e.g. shard createdAt 내림차순 / id 사전순).
3. (§6.1 재검토) `is_relevant` probe 우선순위를 v0.1.5 전제로 재평가 — Phase III 후반 착수 가치 있음을 판단해 주면 MOIM 이 호출부 wiring 준비.

### 12.8 MOIM 쪽 구현 상태 (DOSI 가 확인할 필요 없음 · 참고)

- `src/turn-prime.ts` (신설) — L0 TurnPrime 클래스 · reset/setQuery/setVariants/ingestCitations/snapshot.
- `src/moim.ts` — `handleTurn` 을 rewriter sequential → 단일 `resolveContext(query=원본, altQueries=merged)` 로 재구성. `getTurnPrimeSnapshot()` 공개.
- `src/working-memory.ts` — header 에 L1 위치 문서화 (동작 변화 없음).
- `test/scenarios.test.ts` S14 (expand · 11 assertion) · S21 (재작성 · 13 assertion · `s21_rewriterSingleCallMerge`) — 단일 호출 확인, altQueries 병합본, L0 snapshot, `mergeResolutions` 순수 유틸 단위 검증.
- `GAP-REPORT.md` §4.3 — 배경 / 구조 / 2-call 해체 근거 / 트레이드오프 / v0.1.6 write-path 계획.
- 33 smoke + 79/82 scenarios (3 known-regression · renderer↔strip 경계 · §7.6) + 132 Phase D = **247 assertion**.

---

## 13. v0.1.7 supplement · `sceneMembers[]` 별도 경로 · Pattern A 조건부 follow-up (2026-04-24)

> MOIM v0.1.7 에서 Active reasoning **Pattern A (scene-gap detection)** 를 도입함. `ACTIVE-REASONING-DESIGN.md §1` 이 설계 근거. MOIM-side 변경이 대부분이고 DOSI 계약에는 **한 개의 추가 (optional) 필드**만 생긴다. §12 는 그대로 유효하고, §13 은 그 위에 얹힌다.
>
> 근거 · 검증: `moim/src/gap-detector.ts` · `moim/src/types.ts` · `moim/src/dosi-client.ts` · `moim/src/moim.ts` · `moim/test/scenarios.test.ts` S25~S27 · `moim/GAP-REPORT.md` §4.5.

### 13.1 신규 필드 — `ResolvedContext.sceneMembers?: SceneMember[]` (**선택적**)

```typescript
interface SceneMember {
  id: string;                // DOSI opaque shard id (사용자 노출 X)
  sceneId: string;           // 이 member 가 속한 scene citation 의 id
  label: string;             // 자연어 (R-I9/10 1차 방어선 적용 — §3.3)
  spatialLabel?: string;
  score: number;             // 이번 query 에 대한 scene-local 재랭킹 점수 (0~1)
  alreadyCited: boolean;     // 이 id 가 이번 응답의 citations[] 에도 같은 id 로 들어가 있는가
}

interface ResolvedContext {
  citations: Citation[];     // 그대로 (canonical)
  supersededIds?: string[];  // 그대로
  sceneMembers?: SceneMember[];  // ← 신규 · 선택적
  // ... v0.9 compat
}
```

**언제 내려주는가** (권장):
- 응답의 `citations[]` 에 **scene citation 이 포함된 경우** 만. 그 scene 의 member shard 들에 대해, **이번 query 와의 scene-local jaccard score** 를 얕게 계산해 SceneMember 로 내린다.
- scene citation 이 0 개면 `sceneMembers` 를 빼는 편이 좋다 (MOIM 은 undefined/empty 둘 다 동일 처리).
- 같은 id 가 중복으로 들어오지 않도록 (같은 shard 가 여러 scene 의 member 여도 1 번만 추천).

**왜 citations 에 인라인하지 않는가** — §3.6 (`includeSceneShards=false` 정책) 을 유지하기 위함. MOIM 의 assembler 는 scene citation 의 member 를 dedup 으로 소비하며, DOSI 가 또 같은 member 를 inline 하면 중복 · 토큰 낭비였다. `sceneMembers[]` 는 **citations 와 분리된 얕은 경로** 로, content 를 포함하지 않고 label/score 만 내려줘 assembler 가 절대 건드리지 않는다. MOIM 의 gap-detector 전용.

**content 를 왜 빼는가** — Pattern A 는 "label+score 만 보고 gap 판정" 후 targeted follow-up 으로 content 를 가져온다 (§13.2). 즉 **이 필드로 내리는 건 "이런 shard 가 있다"는 메타 뿐**. 실제 shard content 는 필요 시 follow-up 응답에서 받으면 충분.

**DOSI 가 미지원일 때** — undefined 로 내려도 되며, MOIM 은 Pattern A 경로를 자동 skip (opt-in 조합 외에는 동작 동일). DOSI Phase III 에서 이 필드 구현은 **선택적 · 일정 영향 낮음**.

### 13.2 Pattern A 조건부 follow-up — **turn 당 최대 2 RPC**

MOIM 이 `sceneGapDetection=true` opt-in 이고 `sceneMembers` 가 내려왔을 때, 1 차 응답으로 답변 draft 를 생성한 뒤 **놓친 member 가 있으면** 같은 turn 안에서 2 번째 `resolveContext` 를 호출한다.

```
[primary]  query      = userMessage
           altQueries = (rewriter 경로 그대로)
           pinnedIds  = 세션 누적 pinnedIds
           options    = { includeSceneShards: false, retrievedThreshold, hintThreshold, ... }

[gap follow-up]  query     = userMessage        ← 원본 동일
                 pinnedIds = [gap candidate shard ids]   ← Pattern A 가 선정
                 topK      = pinnedIds.length
                 options   = { includeSceneShards: false, budgetMs = remaining }
```

- **조건부** — gap detector 가 `hasGap=true` 를 내면만. 대부분의 turn 에선 발생 안 함 (평균 RPC 1.0~1.2 가정).
- follow-up 의 `pinnedIds` 는 MOIM 이 알아낸 gap candidate (≤ 3 개 · `maxCandidates` 로 cap).
- DOSI 측에서 이 pinnedIds 는 **기존 `pinnedIds` 계약 그대로**: user-pinned role + score=1.0 으로 citations 에 강제 포함. 별도 새로운 semantic 추가 없음.
- **DOSI 관점에선 §12.1 의 "1 RPC" 에서 Pattern A 가 활성일 때만 "최대 2 RPC"** 로 상향. rate limit / concurrency 를 본다면 Pattern A opt-in 사용자에 한해 이 점만 유의.

### 13.3 pinnedIds 재사용 · 세션 오염 금지

follow-up 의 `pinnedIds` 는 **turn-local** 임. MOIM 의 L1 세션 `pinnedIds` (§2.2 의 pinnedIds 누적) 에 **append 하지 않음**. DOSI 측은 따로 신경 쓸 게 없지만, pinnedIds 의 "사용자가 명시적으로 지정" 의미가 이 follow-up 호출에선 **MOIM-driven system pin** 으로 약간 바뀐다.

- 사용자 경험적으로는 동일 — Pattern A 로 회수된 citation 도 role=user-pinned 로 footnote 에 내려간다 (`(사용자 지정)` 태그). 만약 DOSI 가 `reason` 에 "사용자가 지정" 을 넣고 있다면 follow-up 시에는 생략 또는 "요약 맥락 보강" 같은 자연어로 바꿔도 된다 (R-I9/10 1차 방어선 유지 범위).
- 이 구분이 혼란을 주면 v0.1.8 에서 `options.autoPinReason?: string` 같은 힌트를 MOIM 이 내려 보낼 수 있도록 합의. MVP 에선 불필요.

### 13.4 `supersededIds` — follow-up 과의 일관성

§12.3 의 "단일 호출 내부 일관성" 은 그대로. follow-up 호출도 독립된 1 회 응답이므로, 같은 규칙만 적용. follow-up 의 `supersededIds` 가 primary 에서 active 로 내린 id 를 가리키면 MOIM 은 L1 에서 evict 한다 — 그건 cross-turn 과 같은 정상 경로.

### 13.5 `sceneMembers[]` 의 label / spatialLabel 유출 가드

§3.3 의 R-I9/10 **1 차 방어선** 을 `sceneMembers[]` 에도 동일하게 적용:

- `label` / `spatialLabel` 에 내부 opaque id, district code, scene internal hash 가 노출되지 않도록.
- `sceneId` 필드는 MOIM 이 gap 집계 (affectedSceneIds) 에만 쓰고 사용자 output 에는 안 흘린다.
- `id` (shard id) 역시 MOIM 이 pinnedIds 로 재사용할 뿐 사용자 output 으로 안 간다.
- `cite_memory` 응답의 leak 가드와 동일 기조.

### 13.6 DOSI → MOIM 돌려줄 질문 (이번 supplement 추가분)

1. **`sceneMembers` 에 대한 scene-local 재랭킹 score 계산** — DOSI 쪽에서 query → member 의 얕은 score 를 내기 위해 어떤 signal 을 사용할 것인지 (scene convergence bonus / BM25 seed / embedding cache). 이걸 MOIM 의 `jaccardThreshold` 와 맞춰 보정할 수 있도록 초기 분포만 공유 요청.
2. **한 응답에 `sceneMembers` 총 개수 상한** — scene 이 크면 member 가 수십 개일 수 있음. MOIM 은 전부 순회하지만 payload 크기 고려하면 상한 (e.g. 20?) 이 타당. DOSI 측 실용 상한 공유 요청 (필요하면 MOIM 도 client-side cap 추가).
3. **`alreadyCited` 산출 방식** — DOSI 가 citations[] 와 교차해서 표기하는 게 맞는지, 아니면 MOIM 이 후처리로 계산해야 하는지. MOIM 의 Mock 은 DOSI 쪽 계산을 전제로 만들었지만, 실 DOSI 가 어렵다면 MOIM 쪽 fallback 으로 옮길 수 있음.
4. **includeSceneShards 와의 관계** — `includeSceneShards=true` 와 `sceneMembers` 를 동시에 내려도 되는가? MOIM 은 `includeSceneShards=false` 만 사용 중이라 실무적으로 충돌 없음. DOSI 가 둘 다 있을 때의 동작을 명시해줄 것 (대안: `sceneMembers` 는 `includeSceneShards=false` 때만 유효하다고 계약).

### 13.7 DOSI 가 **하지 않아도** 되는 것 (명확화)

- Pattern A 의 **gap 판정 자체** 는 MOIM 책임. DOSI 는 `sceneMembers[]` 를 내려주기만 하면 됨.
- follow-up 호출의 `pinnedIds` 는 MOIM 이 계산. DOSI 는 기존 pinnedIds 계약 그대로 처리만.
- draft LLM / final LLM 구분은 MOIM 내부 흐름 — DOSI 관여 영역 아님.

### 13.8 MOIM 쪽 구현 상태 (DOSI 가 확인할 필요 없음 · 참고)

- `src/gap-detector.ts` (신설) — `detectSceneGap` 순수 함수. query/draftCitedKeys/selectedCitations/sceneMembers 입력 → `GapReport` 출력.
- `src/types.ts` — `SceneMember` 인터페이스 + `ResolvedContext.sceneMembers?`.
- `src/dosi-client.ts` — `MockDosiClient.resolveContext` 가 citations 에 승격된 scene 의 memberShardIds 를 훑어 `sceneMembers` 생성 (label + score + alreadyCited 포함).
- `src/turn-prime.ts` — `sceneMembers` / `gap` 필드 + snapshot (`sceneMemberCount` · `gap`).
- `src/moim.ts` — `handleTurn` 에 Pattern A 분기 (draft Haiku · gap detect · 조건부 follow-up + re-assemble · final Sonnet). Pattern D 블록은 건드리지 않음.
- `test/scenarios.test.ts` S25 (9 assertion · 2 RPC + pinnedIds 일치 + footnote 확장) · S26 (7 · hasGap=false · 1 RPC 유지) · S27 (6 · default off regression 0).
- `GAP-REPORT.md` §4.5 — 배경 / 구조 / 설계 결정 표 / 검증 / 트레이드오프 / 후속 확장.
- 33 smoke + 126 scenarios (3 known-regression 유지) + 132 Phase D = **291 assertion · Pattern A +22**.

---

## 14. v0.1.8-α supplement · DOMO lite · `sceneMembers` per-scene aggregate 로 교체 (2026-04-24)

> DOMO lite α 통합 세션 (agent-os/DOMO-LITE-INTEGRATION-SESSION-PROMPT.md) 의 Blocker 1 해결. MOIM review 권고 option a 확정. §13 의 flat per-shard shape 을 **per-scene aggregate (+ nested members)** 로 교체. §13 은 v0.1.7 의 역사 기록으로 유지하되, DOMO lite α 이후의 계약은 이 §14 가 source of truth.
>
> 근거 · 검증: `agent-os/DOMO-LITE-INTEGRATION-SESSION-PROMPT.md` §1 Blocker 1 · `mcp-server/docs/PATH-BETA-DOMO-LITE-PROMPT.md` (Path β scope) · `mcp-server/docs/SESSION-2026-04-24-track1.md` §3.3 (handoffMode=all · halo clip · street materialization 축소).

### 14.0 통합 엔진 배치 (2026-04-24 DOMO lite 통합 결정)

v0.1.8-α 의 DOMO lite 는 **MOIM 저장소 단일 패키지**로 배포된다. 이 §14 의
계약은 MCP 경계가 아니라 **MOIM 내부 `moim/src/dosi/` 모듈 경계** 로 적용됨.
mcp-server 저장소는 Path α (Layer B/C 진단 · bench 등) playground 로 유지되며
프로덕션 배포 대상에서 제외된다.

- `DosiClient` interface (moim/src/types.ts §2) 는 그대로 유지.
- 기본 구현을 `InProcessDosiClient` (MOIM 내부 모듈 호출) 로 교체. MCP stdio/SSE
  transport 코드는 작성하지 않는다 (PR#4 `src/dosi-mcp-client.ts` 는 계획에서 제거).
- `MockDosiClient` 는 `moim/test/` 로 이관되어 test 전용.
- 포팅 대상 Keep 목록은 `mcp-server/docs/PATH-BETA-DOMO-LITE-PROMPT.md` 의
  "DOMO lite 통합 · MOIM 저장소 포팅 대상" 섹션에 고정. rerank 축은 scene ·
  recency 만 (Q1 결정).

§14.5 migration matrix 의 파일 목록은 전부 MOIM 저장소 내부이므로 영향 없음.
DOSI-side (mcp-server) 변경은 이 통합 엔진 scope 에서 없다.

### 14.0.2 3 엔터티 구조 (2026-04-24 재정의 v2 · IDENTITY §1)

DOMO lite α 는 3 개 엔터티로 맥락을 표현:

- **Shard** — 원본 대화턴 DB · **node 대상 아님 · BM25 인덱스 대상 아님** ·
  사용자 view 에서 optional 펼침 (서비스 선택).
- **Artifact** — LLM 생성/대화턴에서 추출된 의미있는 결과 · **node 의 source**.
  자동 생성 규칙은 IDENTITY §1.1 (length-threshold · code-block · plan/decision
  pattern · explicit-llm-artifact).
- **GraphNode** — Artifact 와 1:1 · BM25/scene/street/address 의 인덱스 단위.

이 §14 의 `SceneMember.members[].id` 는 **artifact node id**. MOIM 은 필요 시
`sourceArtifactId` → artifact → `sourceShardId` 경로로 원본 대화턴까지 3-hop
접근 (서비스 레이어에서 펼침 여부 결정).

일반 Q&A 대화턴은 shard DB 에만 존재 · 맥락 검색 대상 아님. Artifact 자동
생성 로직은 DOMO lite α 의 ingest pipeline (`moim/src/dosi/` 내부) 에서
구현 · MOIM 본체는 관여 안 함.

### 14.0.1 DOMO lite α Identity 참조

DOMO lite α 의 architectural identity 는 `agent-os/DOMO-LITE-IDENTITY.md` 가
source of truth. 이 §14 의 SceneMember 계약은 그 identity 와 일관되며 특히:

- **shard = 대화턴 원본** (1 turn = 1 shard · chunking 없음) — `members[].id`
  는 원본 대화턴 id (DOSI opaque).
- **scene = `domain filter ∩ street community` 교집합** — `sceneLabel` 은
  `"{domain 이름} / {street 대표 label}"` 생성.
- **street community** 는 connected-components + Jaccard 단순화 (LPA 대신) —
  DOMO-LITE-IDENTITY §3 참조.
- **district / 시·구** 는 α scope 제외 · v0.1.8+ 재고려.
- **Dual retrieval path (Path A 기본 · Path B 자체 address-aware)** — 단일
  BM25 index · 2 scoring 함수 · Merge (address-aware rerank) — DOMO-LITE-
  IDENTITY §5 참조.

### 14.1 신규 shape — `ResolvedContext.sceneMembers?: SceneMember[]`

```typescript
// DOMO lite α · v0.1.8-α · option a (per-scene aggregate)
export interface SceneMember {           // "한 scene 의 member 묶음" (aggregate)
  sceneId: string;                       // scene citation 의 id. MOIM 은 사용자 output 으로 흘리지 않음.
  sceneLabel: string;                    // 자연어. R-I9/10 1차 방어선 적용 (§3.3).
  members: Array<{
    id: string;                          // DOSI opaque shard id (사용자 노출 X).
    label: string;                       // 자연어 footnote-친화 · R-I9/10 적용.
    spatialLabel?: string;               // 자연어 only.
    score: number;                       // 0~1. 이번 query 에 대한 scene-local 재랭킹 점수.
    alreadyCited: boolean;               // 이 member.id 가 이번 응답 citations[] 에 같은 id 로 들어갔는가.
    role?: 'core' | 'halo';              // DOMO lite α 는 halo 기본 off — 실제로는 'core' 만. 필드 자체 생략 가능.
  }>;
}

export interface ResolvedContext {
  citations: Citation[];                 // 그대로 (canonical)
  supersededIds?: string[];              // 그대로
  sceneMembers?: SceneMember[];          // ← §13 의 flat 에서 aggregate 로 교체
  spatialHints?: SpatialHint[];          // 그대로
  // ... v0.9 compat
}
```

§13.1 의 flat shape (`{id, sceneId, label, spatialLabel?, score, alreadyCited}[]`) 은 이 §14 로 **superseded**. DOSI v0.1.8-α 이후 구현체는 이 aggregate shape 만 발행.

### 14.2 왜 aggregate 로 바꾸는가 · Path β 와의 정합성

- PATH-BETA 초안이 per-scene aggregate (streetLabel · coreShardIds · haloShardIds) 를 기본으로 두고 있었고, DOMO lite 는 street · district 계층을 드롭하고 scene 만 유지하므로 **scene 이 유일한 aggregate 단위** 가 됨.
- DOSI 내부 `materializeScenes` 결과가 이미 per-scene 구조. v0.1.7 에서는 MOIM 편의상 flatten 해서 §13 shape 으로 내렸지만, DOMO lite α 는 DOMO full 로의 upgrade path (scene-level 메타 확장 · sceneScore · memberCount · crossSceneEdges) 를 확보해야 하므로 aggregate 가 자연.
- MOIM gap-detector 관점: v0.1.7 은 flat list 순회였으나 aggregate 로 바뀌면 "scene 단위 순회 → 각 scene 안에서 non-cited member 선별" 이중 루프로 재작성. 성능 차이는 무시 수준 (scene 수 ≤ 10, 각 scene 내 member ≤ 20 가정).

### 14.3 R-I9/10 1차 방어선 — 추가 지점

§13.5 의 label/spatialLabel 가드는 동일 유지 · 아래가 추가:

- `sceneLabel` — scene 자연어 제목. 내부 id, scene hash, district code 노출 금지. 필요 시 DOSI 쪽에서 "citeLabel → sceneLabel" 로 정규화 후 발행.
- `members[].role` — `'core' | 'halo'` 만 허용. 내부 enum 값 (예: 'core-street', 'core-session') 노출 금지. DOMO lite α 에선 모두 'core' 거나 생략.
- `sceneId` — MOIM 이 집계 key 로만 사용. 사용자 output 으로 흘리지 않는다는 약속은 §13.5 그대로.

### 14.4 한 응답 내 `sceneMembers` 상한 · 초기 기본값

- 한 응답의 `sceneMembers` 배열 길이 상한: **5** (scene 단위). LongMemEval 관측상 한 턴의 citations 에 scene 이 5 개 이상 뽑히는 경우는 거의 없음 — DOSI 쪽 실용 상한 확인 후 §14.7 에서 조정 가능.
- 각 scene 의 `members` 배열 길이 상한: **20**. halo drop + core 만 기준. DOMO lite α 는 materialization 에서 이 상한을 hard cap.
- MOIM 쪽 client-side cap: `Moim.resolveContext` 이후 즉시 `sceneMembers = sceneMembers.slice(0, 5)` · `members = members.slice(0, 20)` 로 방어. DOSI 가 상한을 어겨도 payload 폭주는 막음.

### 14.5 MOIM-side migration 작업 목록 (PR#3 · PR#4 시점)

DOSI-lite 의 `sceneMembers` 신규 shape 발행 (PR#3) 에 맞춰, MOIM 쪽 코드도 다음을 함께 변경:

| 파일 | 변경 |
|---|---|
| `moim/src/types.ts` | `SceneMember` 재정의 (aggregate) · 기존 flat interface 주석으로 `// v0.1.7 legacy · §13` 보존 주석만 |
| `moim/src/dosi-client.ts` | `MockDosiClient.resolveContext` 응답 구성을 aggregate 로 재작성 |
| `moim/src/gap-detector.ts` | `detectSceneGap` 내부 루프를 scene 단위 → member 단위 2 중 루프로 재작성. 입력 `sceneMembers` 는 aggregate 로 변경 |
| `moim/src/turn-prime.ts` | `sceneMembers` snapshot 카운팅을 `sum(members.length)` 로 |
| `moim/test/scenarios.test.ts` | S25 / S26 / S27 assertion 을 aggregate shape 으로 재작성. 행 수 ≈ 유지 · 의미 동일 |
| `moim/GAP-REPORT.md` §4.5 | "DOMO lite α migration" 서브섹션 추가 — 결정 근거 + before/after diff |

이 변경은 **PR#3 merge 와 동시에** MOIM 쪽에 landing (두 저장소 merge 순서를 DOMO lite α 통합 세션에서 조율). 그 전에 먼저 MOIM 에 선반영되면 mock 테스트가 빨개지고, DOSI 가 먼저 나가면 real client 가 shape mismatch 로 실패. §13 의 flat 은 임시로라도 DOSI-lite 가 동시에 발행할 필요 없음 (PR#4 이전엔 mock 만 동작하므로 MOIM 이 자기 mock 을 같이 바꾸면 끝).

### 14.6 `alreadyCited` · scene-local score 산출 (§13.6 Q 응답)

§13.6 에서 MOIM 이 DOSI 에게 돌려준 3 개 질문의 v0.1.8-α 답:

1. **`alreadyCited` 산출 방식** — **DOSI 가 계산** 확정. `materializeScenes` 가 돌 때 이번 응답의 citations[] id 집합을 교차하여 표기. MOIM 은 이 값 신뢰. Mock 은 이미 DOSI 계산을 전제로 만들어져 있어 호환.
2. **scene-local 재랭킹 score signal** — PATH-BETA Keep 표의 "scene 그룹핑 prompt layout V3" 에서 쓰는 same signal 재사용. 구체적으로는 "scene convergence bonus + BM25 seed" 의 normalized product (0~1). DOSI-lite PR#3 구현 후 초기 분포를 MOIM 세션에 공유 → MOIM 이 `jaccardThreshold` 보정.
3. **`includeSceneShards` 와의 관계** — `sceneMembers` 는 `includeSceneShards=false` 에서만 발행 권장. `includeSceneShards=true` (MOIM 미사용 경로) 에서는 scene citation 이 member shard 를 inline 으로 다 포함하므로 `sceneMembers` 는 DOSI 쪽에서 생략해도 됨. MOIM 이 `includeSceneShards=false` 만 사용 중이라 실무 영향 없음.

### 14.7 DOSI → MOIM 돌려줄 질문 (v0.1.8-α 추가분)

1. **`sceneMembers` 길이 상한 (§14.4)** — scene 당 20, 응답 당 5 는 DOMO lite α 의 초기값. LongMemEval --sample 실측에서 p95 가 이 상한에 자주 닿으면 하향 (cost) 또는 상향 (recall) 어느 쪽으로 이동할지 MOIM 의 쓰임새 기반으로 권고 요청.
2. **`role: 'core' | 'halo'` 필드 보존 여부** — DOMO lite α 는 halo 기본 off 라 실제로 'core' 만 발행됨. 그럼 필드 자체를 v0.1.8-α 에선 빼고 DOMO full 에서 다시 부활시킬지, 아니면 optional 로 남길지 MOIM 권고.
3. **v0.1.7 → v0.1.8-α migration window** — 두 저장소 merge 를 PR#3 과 PR#4 사이에 어떻게 코디할지. DOSI-lite 가 먼저 aggregate shape 으로 상위하고 MOIM 이 mock 수준에서 aggregate 적응 후, PR#4 에서 real client 가 붙을 때 이미 계약이 일치한 상태여야 함. 구체 일정은 DOMO lite α 통합 세션이 관리.

### 14.8 MOIM 쪽 구현 상태 (PR#3 merge 시점 기준 · 참고)

- (PR#3 merge 전) v0.1.7 그대로 · §13 의 flat shape 동작 중.
- (PR#3 merge 직후) §14.5 matrix 의 7 개 변경 landing · 291 assertion 중 S25 / S26 / S27 (22 assertion) 재작성 · 나머지 green 유지.
- (PR#4 merge 후) real DOSI-lite 로 S25~S27 재확인 · mock 경로는 test/dev 용도로 유지 (integration prompt §6 6 번 원칙).

