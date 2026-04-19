# MOIM (ARE) 설계 세션 프롬프트

> 작성: 2026-04-18 · DOSI 세션 측에서 작성
> 다른 세션/agent 에 전달용. 이 파일 경로 알려주면 전체 맥락 복원 가능.
> 경로: `~/Desktop/agent-os/mcp-server/MOIM-DESIGN-PROMPT.md`

---

## ★ 바로 붙여넣을 프롬프트

```
DOMO 메모리 엔진의 MOIM (Agentic Reasoning Engine) 설계 세션이야.
경로: ~/Desktop/agent-os/mcp-server/MOIM-DESIGN-PROMPT.md (이 파일 전체 읽어)

먼저 아래 순서대로 맥락 복원:

1. 이 파일 전체 (MOIM-DESIGN-PROMPT.md)
2. ~/Desktop/agent-os/mcp-server/HANDOFF.md §0 (네이밍 · 계층)
                                     §0.5 (DOSI ↔ MOIM 경계, 필독)
3. ~/Desktop/agent-os/mcp-server/CROSS-SESSION-NOTE.md (경계 · 금지 사항)
4. ~/Desktop/agent-os/mcp-server/ARCHITECTURE.md §14 · §14.5 (DOSI 정체성)

확인 후 설계 작업 시작.

핵심: MOIM 은 "citation-based reasoning engine". DOSI 가 제공하는 구조화된
맥락 (shards + citations + scene address) 을 받아 **인용 기반으로 답변을 생성** 하는
active reasoning layer.

설계 범위 · 주의사항 · 성공 기준은 이 파일 §2~§5 참조.

DOSI 쪽은 Phase III (citation 시스템 · v1.0) 구현 예정. 그 API 를 MOIM 이 소비할 수 있게
인터페이스 먼저 합의하는 것도 이 세션의 일부.
```

---

## 0. 배경 — DOMO 전체 구조

```
 MUNGI (먼지)       — 사용자 대면 서비스 · 기억 맵 UX     [다른 저장소]
   ↓ uses
 DOMO (도모)        — 전체 메모리 엔진
   ├─ MOIM (모임)   — 활성 추론·인용 엔진 (ARE)  ★ 이 세션 주제
   └─ DOSI (도시)   — 공간 구조 장기 기억 (SCE)  [다른 저장소 · mcp-server/]
```

**이 세션 = MOIM 설계.** DOSI 는 `~/Desktop/agent-os/mcp-server/` 에 이미 구현됨 (v0.9).

## 1. 핵심 정체성 — Citation-based Reasoning

DOMO 전체가 **인용 기반 추론 엔진** 이라는 정체성을 갖는다 (ARCHITECTURE §14.5).

모든 MOIM 응답 = 5 계층 인용 조립:
- **user citation** — 사용자 원문 인용
- **retrieval citation** — DOSI 가 찾아준 shard 인용
- **scene citation** — DOSI 의 scene (맥락 주소) 인용
- **spatial citation** — DOSI 의 시/구/주소 인용
- **ancestry citation** — shard 의 부모·자식 chain 인용

DOSI 는 아래 4 가지 (retrieval · scene · spatial · ancestry) 자동 제공.
MOIM 은 user citation + 전체 조립 + 답변 생성 담당.

---

## 2. MOIM 이 책임지는 것 (설계 범위)

### 2.1 Input / Output

```
Input:
  · user query (자연어)
  · (선택) 이전 대화 이력 (session state)
  · DOSI 의 ResolvedContext (아래 §3 참조)
    = { relevantShards, scenePrompt, citations, spatialHints }

Output:
  · 사용자 답변 (인용 마커 포함)
  · (선택) 답변의 citation chain 구조화 데이터
  · (선택) 다음 행동 plan (tool call 등)
```

### 2.2 필수 기능

1. **Query 해석 · intent 추출**
   - "답변이 가능한 질문인가" · "DOSI 에서 조회가 필요한가" · "외부 tool 필요한가" 판단
   - Sub-query 분해 (multi-step reasoning 필요 시)

2. **DOSI 소비 로직**
   - DOSI MCP tool (`resolve_context`, 향후 `cite_memory`) 호출
   - ResolvedContext 받아서 답변 조립 재료로 활용
   - DOSI 의 citation metadata 를 답변의 인용 구조로 변환

3. **Reasoning · 답변 생성**
   - LLM 호출 (후보: Claude Sonnet 4.6 · Haiku 4.5 · GPT-4o 등)
   - Citation 을 grounding 으로 사용 — hallucination 제어 핵심 메커니즘
   - "근거 없는 주장 금지" 원칙 (citation 없으면 "정보 없음" 명시)

4. **Tool orchestration** (선택 · 확장)
   - 다른 MCP tool 호출 결정 (웹 검색, 계산, 외부 API 등)
   - DOSI + 외부 tool 결과 통합

5. **답변 형식 렌더**
   - 인용 마커 (`[scene#3]`, `[shard:abc]` 등) 표시
   - 읽기 좋은 자연어 + 근거 추적 가능한 구조
   - R-I9/10 준수: DOSI 내부 ID (node id, district id 등) 절대 노출 금지

### 2.3 책임지지 않는 것 (DOSI 영역)

- Shard 저장 · indexing · retrieval
- Scene 형성 · scope filter · query rerank
- 주소 체계 (시/구/scene) 구축
- Retrieval 정확도 개선

→ 이건 DOSI 개선 세션에서. MOIM 세션은 DOSI output 을 신뢰하고 소비만.

---

## 3. DOSI 인터페이스 (현재 v0.9, v1.0 에서 확장)

### 3.1 현재 DOSI MCP tool (v0.9)

**`dosi.resolve_context(query, topK=15, options)`**
```typescript
Input: { query: string, topK?: number, options?: { includeSceneShards?: boolean } }
Output: ResolvedContext = {
  matchedNodes: Array<GraphNode & { score }>
  relevantShards: Shard[]           // 원문 shard (content 포함)
  scenePrompt: string               // 렌더된 scene prompt (MOIM 에 바로 주입 가능)
  domainMix: Record<string, number>
  spatialHints: SpatialHint         // activeStreets · activeDomains · activeDistrictUnits
  estimatedTokens?: number
  scenePromptInternal?: unknown     // 내부 구조 (renderer α/β mode 토글)
}
```

현재 MOIM 쪽에서 **가장 단순히 소비**: `scenePrompt` 를 그대로 LLM prompt 에 주입하면 작동.

### 3.2 Phase III (v1.0) 에서 추가될 citation API

DOSI 다음 세션에서 구현 예정. MOIM 과 협의 필요:

**`dosi.cite_memory(sceneId | shardId)`** (가칭)
```typescript
Input: { sceneId?: string, shardId?: string }
Output: {
  type: 'scene' | 'shard'
  id: string
  label: string                // 사용자 노출용 자연어 ("출근길 고민 맥락")
  content?: string             // shard 인 경우 원문
  spatial: { domain, districtId?, streetId? }  // 공간 주소
  ancestry?: string[]          // parent/child chain
  createdAt: number
}
```

**`ResolvedContext.citations` 필드 추가** — resolveContext 호출 시 자동 제공:
```typescript
citations: Array<{
  type: 'shard' | 'scene' | 'domain' | 'district'
  id: string                   // 내부 id (MOIM 저장용, 사용자 노출 X)
  marker: string               // 사용자 노출용 [scene#3] 형식
  shardIds: string[]           // 이 citation 이 가리키는 shard 들
  score: number                // citation 의 relevance
  reason: string               // "query 의 'foo' 맥락" 등 자연어 근거
}>
```

### 3.3 MOIM 가 요구해야 할 인터페이스 (설계 discussion 포인트)

- **Streaming 지원?** resolveContext 는 동기. 대용량 shard 시 streaming 필요한지 합의
- **Session state?** DOSI 는 stateless retrieval. 대화 이력은 MOIM 이 관리? DOSI 에 저장?
- **Shard 쓰기 권한?** MOIM 이 새 대화에서 생긴 맥락을 DOSI 에 저장 (store_memory)하는 timing
- **Multi-modal?** 이미지/파일 맥락 처리 경로 (현재 DOSI 는 text only)
- **Error handling?** DOSI retrieval 실패 시 MOIM fallback 경로

---

## 4. 설계 작업 목록 (이 세션 task)

### Phase A — Interface 합의 (DOSI 와 공동)
1. `dosi.cite_memory` MCP tool spec 확정 — 입출력 형식
2. `ResolvedContext.citations` 필드 구조 최종안
3. Citation marker 형식 (`[scene#N]`, `[shard:xxx]`, 또는 다른 형식)
4. Session state ownership (누가 대화 이력 관리)
5. MOIM → DOSI 쓰기 (store_memory) timing · 권한

### Phase B — MOIM 내부 설계
1. **Query router** — query 가 DOSI 호출 필요한지, 외부 tool 필요한지 판단
2. **Prompt assembler** — DOSI ResolvedContext + 대화 이력 → LLM prompt
3. **Citation renderer** — LLM 답변 + DOSI citation metadata → 사용자 답변 포맷
4. **Hallucination 제어** — citation 없는 assertion 탐지 + 필터
5. **Tool orchestration** (선택) — 외부 MCP 호출 플로우

### Phase C — Implementation
- Language: TypeScript 권장 (DOSI 와 같음)
- MCP 서버로 노출? 또는 library?
- Storage: MOIM 자체 state 는 최소화. DOSI + file/kv 위임
- LLM backbone: 협의 필요. 비용 · latency · 품질 trade-off

### Phase D — 검증
- End-to-end test: user query → DOSI → MOIM → answer
- Citation traceability: 답변의 모든 factual claim 이 citation 에 연결되는지
- Hallucination 감소 측정 (DOSI v0.9 대비)
- Latency · cost 측정

---

## 5. 성공 기준

### Must-have
- [ ] DOSI ResolvedContext 를 받아 답변 생성 가능
- [ ] 모든 factual claim 이 citation 에 연결됨 (no ungrounded assertion)
- [ ] 사용자 답변에 citation marker 표시됨
- [ ] DOSI 내부 ID (node id 등) 노출 안 됨 (R-I9/10)
- [ ] 기본 QA 작동 (LongMemEval sample 60Q 기준)

### Should-have
- [ ] Multi-step reasoning (sub-query 분해)
- [ ] Hallucination rate < DOSI v0.9 single-shot 수준 (Binary 38.3% · Halluc 16.7% baseline)
- [ ] Session state 관리 (대화 이력 활용)
- [ ] External tool 호출

### Nice-to-have
- [ ] Streaming 답변
- [ ] Multi-modal input
- [ ] Citation 시각화 (map view, graph view)
- [ ] User feedback 반영 (틀린 답 수정 → DOSI 재학습)

---

## 6. 검증 · 평가 주의

**★ DOSI 개선 세션의 CROSS-SESSION-NOTE 와 같은 원칙:**

1. **MOIM 성능 측정은 DOSI 통제 조건 하에서**:
   - 같은 DOSI output 을 여러 MOIM 설계에 먹여서 비교
   - DOSI 변화와 MOIM 변화 섞이지 않게 주의

2. **LongMemEval 주의**:
   - QA accuracy 는 LLM 선택 · prompt · DOSI 모두 영향
   - MOIM 만의 기여 측정 = same DOSI · same LLM · prompt 만 변경

3. **Hallucination 측정**:
   - Judge LLM (Sonnet 4.6) 으로 답변의 citation faithfulness 평가
   - DOSI 가 준 citation 안의 내용만 인용했는가
   - DOSI 가 안 준 정보로 답했는가 → hallucination

4. **DOSI 와의 합동 실험**:
   - DOSI 가 제공하는 retrieval 이 변할 때 MOIM 답변 품질이 어떻게 따라 변하는지
   - MOIM 이 좋은 DOSI output 을 제대로 활용하는지 검증

---

## 7. DOSI 현재 상태 · 최근 결정 (MOIM 설계에 영향)

(CROSS-SESSION-NOTE.md 의 내용 요약)

**살아있는 설계 (MOIM 이 전제로 받아들일 것):**
- `resolveContext` 의 `handoffMode: 'gamma'` default — scope filter + query rerank
- `scenePropagation` default `'off'`
- `districtMode` default `'off'` (citation 에서 활용 예정)
- `buildSceneNetwork` Jaccard cutoff 0.10
- Scene = 걸러진 맥락층 (scope filter), shard = 노드 조합 의미 덩어리 (원문 보존)

**죽은 경로 (MOIM 이 의존하지 말 것):**
- `searchShardsWithStreetWalk / Dong / DistrictScope / AddressHint` — dead path
- scene-to-scene propagation — 노이즈
- centroid anchor 추출 — 원문 소실 −62pp
- LPA street — 실패

**DOSI 의 retrieval 상한 (LongMemEval 60Q):**
- 90% (hit@5 baseline) + 몇 %p γ 개선 = 약 95% 이론 상한
- 4 Q structural miss = BM25 fundamental miss, DOSI 공간 구조로 도달 불가
- **MOIM 은 이 4 Q 에선 "정보 없음" 답하는 게 옳음** — hallucinate 하지 말 것

**다음 돌파구 후보 (DOSI 쪽 · MOIM 도 협력 가능):**
- Query rewriting (LLM 1-shot) — MOIM 에서 구현 고려 가능 (DOSI 호출 전 query 확장)
- Embedding backbone 전환
- Field-based scene (Phase IV · embedding 필요)

---

## 8. 질문 리스트 (DOSI 세션에 다시 물어볼 것)

MOIM 설계 중 DOSI 쪽 결정 필요한 사항:
- [ ] Citation marker 형식 합의
- [ ] Session state ownership
- [ ] Shard 쓰기 timing · 권한
- [ ] Query rewriting 을 MOIM 에서 할지 DOSI 에서 할지
- [ ] Streaming 지원 여부
- [ ] Error handling protocol (DOSI 실패 시)

이 질문들은 DOSI 세션에 전달 (`~/Desktop/agent-os/mcp-server/` 쪽).
