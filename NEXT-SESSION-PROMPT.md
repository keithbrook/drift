# NEXT-SESSION-PROMPT · DOSI Phase III

> 작성: 2026-04-18 (Phase I · II · γ 검증 세션 종료 시점)
> 경로: `~/Desktop/agent-os/mcp-server/NEXT-SESSION-PROMPT.md`

---

## ★ 새 세션에 바로 붙여넣을 프롬프트

아래 ``` 사이 블록을 copy 해서 새 세션에 그대로 붙여넣기. 이후 이 문서의 나머지 절을 자동 참조해 작업 시작.

```
DOSI 엔진 개발 다음 세션이야. 경로: ~/Desktop/agent-os/mcp-server/

우선 아래 문서 순서대로 읽고 맥락 복원해:
  1. NEXT-SESSION-PROMPT.md (이 파일)
  2. ARCHITECTURE.md §14 (Phase I · II 결과) · §14.5 (DOSI 정체성 재정리) · §15 (자기장 개념)
  3. HANDOFF.md §8 Part B (2026-04-18 오후 작업)

건들지 말 것 (이전 세션 검증 완료):
  · resolveContext 의 handoffMode: 'gamma' default
  · buildSceneNetwork 의 Jaccard cutoff 0.10
  · scenePropagation default 'off'
  · districtMode default 'off'

이번 세션 목표 (우선순위 순):

1. ★★★ Phase III — Citation System (v1.0 버전업)
   - NEXT-SESSION-PROMPT §2 A 참조
   - 구현: ResolvedContext.citations 타입, [scene#N] 마커, cite_memory MCP tool
   - 1 세션, 200-300 줄
   - DOSI 의 commercial 차별화 핵심

2. ★★★ Query rewriting 검토 — 성능 돌파구 후보 1 순위 (task #43)
   - LLM 1-shot 으로 query 확장 → BM25 재시도
   - 4 Q structural miss 중 일부 해결 기대
   - Phase III 와 병행 가능

3. (선택) V3 prompt variant — scene-grouped shards handoff
   - P2_beta_v3 추가 후 60Q QA ablation 재측정

우선 TaskList 확인해서 #33 (citation) · #34 (identity) · #43 (query rewrite)
상태 점검. 그 후 진행 방향 나와 의논하고 시작.

자기장 (Phase IV) 은 이번 세션 범위 밖 (task #42 · Mac embedding 필요).
현재 성능 수치: Binary 38.3% / Halluc 16.7% / Missing 31.7% (P2β + γ · 60Q).
```

---

## 0. 먼저 읽을 것 (순서대로)

1. **이 파일** (전체)
2. `ARCHITECTURE.md` §14 (Phase I · II 결과) · §14.5 (DOSI 정체성 재정리)
3. `HANDOFF.md` §8 Part B (2026-04-18 오후 작업)
4. 필요시 `ARCHITECTURE.md` §3 (자기장 deprecated), §13 (Semantic Accumulation 기각)

**★ Git 커밋 규칙 (이전 세션 실수 교훈):**
- Phase 완료마다 commit. 세션 끝날 때 한 번에 몰아서 commit 하지 말 것.
- 설계 변경 완료 → commit · 검증 통과 → commit · 문서 업데이트 → commit
- Commit message 에 "어떤 가설 · 어떤 수치 · 어디 참조" 명시
- 세션 시작 시 `git log -10` 로 이전 상태 확인
- 세션 끝 시 `git status` 가 clean 해야 함 (또는 WIP commit 이라도)
- Ref: `commit-session-work.sh` (이전 세션 누적을 logical 5-6 commit 으로 분리한 예)

**건들지 말 것 (검증 완료된 설계):**
- `resolveContext` 의 `handoffMode: 'gamma'` default — 검증 완료
- `buildSceneNetwork` 의 Jaccard cutoff 0.10 — sweet spot
- `scenePropagation` default `'off'` — LongMemEval 에서 무해화돼도 positive 없음
- `districtMode` default `'off'` — retrieval 영향 0
- `sceneAdjDfRatio` default 0 (미활성) — D3' 에서 무해 확인. 특정 데이터 유형에서 활성 검토 가치.

**추가 발견 (Session 종료 직전, 2026-04-18):**

### Scene 네트워크 pseudo-bridge (D1 / D2' / D3')
- Scene 네트워크의 Component 1 (93/102 shards) 원인 = 어시스턴트 filler 말투 공유 (happy · these · specific · recommend 등 48 개 token)
- `sceneAdjDfRatio=0.5` env 로 extended stopword 활성 시 components 10 → 15, largest 13 → 8
- Propagation 독성 제거 성공, 단 positive signal 은 없음 (LongMemEval 한계)
- 논문 narrative: H2 는 "개념 실패" 가 아니라 "오염된 metric 에서 실패"

### ★ 자기장 (Field) 개념 재정립 (ARCHITECTURE §15)

**이 세션이 놓친 핵심:** 내가 이전에 구현한 자기장은 scene-to-scene propagation. 하지만 진짜 자기장은 **node-edge level field effect**.

**정확한 concept:**
```
강한 edge → 주변 node graph 영역에 field 형성 → graph hop 따라 decay
           → field 강도 높은 영역의 node 들이 같은 scene 으로 묶이는 경향
```

- 자기장 = scene formation force, **not retrieval propagation**
- Decay 가 핵심 (물리학 field 처럼 거리에 따라 약해짐)
- Field overlap = scene 후보, soft boundary, multi-membership 가능
- 현재 코드 어디에도 **진짜 field mechanism 은 구현된 적 없음** — 이름만 있었음

### Field intensity first probe 결과 (`study-field-intensity.ts`)

현재 node graph 에 field 개념을 사후적으로 씌워봄:

- **Edge weight 가 binary** (0.5 · 1.0): 97.8% 가 0.5. Field gradient 불가.
- **Scene 경계가 edge density 와 역방향**: intra-scene 11k edges vs inter-scene 66k (6배). BM25 scene 이 graph topology 무시.
- **Scene 경계 drop 0.87** — 거의 없음. Scene 은 field 경계가 아님.
- **Scene CV 평균 0.32** — 부분 정렬 (큰 scene 만 균일).
- **Top field intensity nodes 가 모두 상투어** ("happy help", "tips", "here some") — pseudo-field hub.

**결론:** 자기장 개념이 DOSI frame 에 맞지만, **현재 edge weight 가 flat 해서 실제 field 발휘 불가**. Field-based scene 구현 전 필수 선작업:

1. **Edge weight 재설계** — continuous 강도 (IDF 가중 공유 단어 / embedding sim / co-retrieval 빈도)
2. **Scene formation 재설계** — weighted graph community detection (Louvain 등)
3. **BM25 scene 과 field scene 비교 실험**

### F1 Pilot 결과 (study-field-pilot.ts · 2026-04-18)

IDF 가중 edge + weighted LPA 로 field community 형성 시도:

```
communities: 4개 (sizes: 1775, 2, 1, 1)
largest community: 3558 nodes 중 1775 (50%)
```

**실패.** Weighted LPA 도 충분 분해 못 함. 이유:
- Hub community top tokens: "tips · trip · bike · consider · new" — DF 47-114 일상 어휘
- BM25 scene 22 개 전부가 가장 큰 field community 에 포함 — field 가 더 coarse
- Singleton 들만 의미 있음 (unique domain vocab: medications, sexual terms 등)

**진단:**
- LongMemEval 어휘 universe 가 작아서 IDF 차별화 부족
- Node label (60자 키워드) 이 짧아 discrimination 약함
- **결과: node label + word overlap 이 너무 약한 signal**

### 버전업 계획 (2026-04-18 세션 말)

```
v0.9 (현재) — Baseline + γ
  · Phase II γ default (scope + rerank)
  · 60Q Binary 38.3 · Halluc 16.7 · Missing 31.7
  · Production 가능하나 성능 차별화 약함

v1.0 — Citation System (Phase III)
  · cite_memory MCP tool + [scene#N] 마커
  · Commercial 핵심 차별화
  · 1 세션, 200-300 줄
  · 성능 변화 없음 (retrieval 동일)

v1.5 — Dynamic Usage (H1)
  · Scene.accessCount · lastAccessedAt · 유동인구
  · 1 세션, 100-150 줄
  · 미세 성능 개선 기대

v2.0 — Field-based Scene (Phase IV)
  · embedding-based edge weight + Louvain/weighted-LPA
  · Mac 환경 전제 (sharp)
  · 2-3 세션, 400-600 줄 + 실험
  · 성능 미지, pilot 필요

각 버전 backward-compatible:
  DOSI_CITATION=on (v1.0)
  DOSI_USAGE_TRACKING=on (v1.5)
  DOSI_SCENE_FORMATION=field (v2.0)
```

### 상용화 판단 (2026-04-18 세션 결론)

**현재 DOSI = differentiated architecture with marginal performance.**

- 순수 성능 (BM25 대비 +2-3pp binary) 으로는 차별화 약함
- 진짜 가치: citation · navigation · MCP ecosystem 통합 · memory persistence
- Commercial 경로: **citation 중심 차별화** 먼저, 성능 돌파구는 R&D 트랙

**성능 돌파구 후보 (우선순위):**

1. ★★★ **Query rewriting** — LLM 으로 query 확장 후 BM25 재시도. 간단 구현. 4 Q structural miss 해결 가능성. v1.0 에 슬쩍 붙일 수 있음.
2. ★★ **Phase IV Field (embedding edges)** — 자기장 정식 구현. conversational data 에선 불확실, document retrieval 에선 유력.
3. ★★ **Embedding backbone 전환** — BM25 대체. 현대 retrieval 표준. Mac 필요.
4. ★ **H1 Usage tracking** — 장기적 유용.
5. ★ **inferDomain 개선** — 시 기반 scope narrowing 보강.

### Phase IV 재설계 필요성

F1 결과가 보여준 것: 자기장 개념은 맞지만 **이 데이터에서 원자재 부족**.
BM25 scene 이 아이러니하게도 이 데이터 유형에서는 가장 field-like 한 분해.

**더 aggressive 한 접근 필요:**

| 방향 | 필요 작업 | 예상 |
|---|---|---|
| A. **Shard-pair embedding similarity edges** | Mac (sharp) 필요. embedding 이 의미 공간 직접 비교 | 가장 유망 |
| B. Strict token filtering (MAX_DF 20%) | validTokens 더 제한 | 중간 |
| C. Louvain with resolution parameter | community size 제어 | 중간 |
| D. Co-retrieval 기반 edge (H1 usage) | H1 구현 선작업 | 최고지만 오래 |

**추천 경로 (Phase IV):**
1. Phase III (citation) 먼저 완료
2. A 방식 Mac 에서 pilot (embedding 기반 shard-pair edge weight)
3. 결과 좋으면 field-based scene formation 전환
4. 좋지 않으면 자기장 개념은 "현재 infrastructure 에선 실현 불가" 로 결론, ARCHITECTURE §15 에 추가 기록

---

## 1. 현재 상태

### 확정된 retrieval 설계
```
resolveContext (default handoffMode='gamma'):
  1. searchShardsOnly → seedCandidates (BM25 + embedding)
  2. seedScenes = seed top-10 의 anchor scene
  3. scope = seedScenes 의 member shard 집합
  4. scope 필터 + query BM25 rerank → candidateShards
  5. rerank (5-axis bonus) → top-k
  6. scene prompt 렌더링
```

### 검증 수치 (60Q · Mac QA ablation)
| Prompt | ΔBinary (γ vs all) | ΔMissing |
|---|---|---|
| P0   | +1.7 | 0 |
| P1   | +1.7 | 0 |
| P2α  | +1.7 | -3.3 |
| **P2β**  | **+3.3** | **-3.3** |

P2β + γ 종합: Binary 38.3 · Halluc 16.7 · Missing 31.7 (세션 최고).

### Retrieval 상한 (60Q)
- 54 Q: BM25 seed 로 hit@5
- 1 Q: γ 가 rank-1 개선 (LLM downstream 에 Binary +1.7pp 증폭 기여)
- 2 Q: scope 안에 정답 있으나 rerank 가 못 끌어올림 (잠재 개선 여지)
- 4 Q: **BM25 fundamental miss** — seed 가 엉뚱한 scene 감지. DOSI 공간 구조로 도달 불가

---

## 2. 다음 세션 우선순위 (Phase III)

### A. Citation 시스템 (★★★ 최우선)

**왜 지금:** scene scope filter 가 검증된 지금이 구현 적기. DOSI 의 MOIM 차별화 핵심축. `task #33 / #34 / #35` 에 연결.

**설계 스케치:**
- `cite_memory` MCP tool — scene id + anchor shard ids 기반
- `ResolvedContext.citations: Array<{sceneId, shardIds, score, reason}>` 추가
- 프롬프트에 `[scene#N]` 마커 삽입 → MOIM 이 답변 시 해당 마커 참조 가능
- citation chain: shard → scene → domain(시) → 구(DistrictUnit 있으면)

**MOIM handoff format 재논의:**
- V1 (current): 전체 shards + spatial hint
- V3 (후보): scene 헤더 + 그 아래 shards (scene-grouped)
- V2 (기각): scene digest 만 — 정답 상실 위험 (이번 세션 V4 anchor 실패로 확인)
- V3 실험 시 prompt-variant 에 추가 + QA ablation 재측정

**구체 task 후보:**
1. `Scene` entity 에 `anchorShardIds?: string[]` 정식 field 추가 (현재 engine 캐시만)
2. `ResolvedContext.citations` 타입 정의 + resolveContext 에서 채움
3. `cite_memory` MCP tool 구현
4. prompt-variant 에 V3 (scene-grouped) 추가
5. QA ablation 으로 V1/V3 비교 (60Q × 8 trial = ~30 분 실행)

### B. DistrictUnit 재위치 (★★)

구는 retrieval 영향 0 확정. citation 계층에서 역할 가능.

**선택지:**
- (B1) citation 메타데이터로만 사용 — 답변에 구 label 붙이는 정도
- (B2) 완전 폐기 — 관련 코드 제거
- (B3) Phase III 에서 재설계 — 시 내부 scene cluster 로 구 재정의

**추천: B1** — 구조 유지하되 retrieval path 에서 제거, citation label 로만 노출. 완전 폐기는 rollback 불가.

### C. Structural miss 4 Q 탐구 (★★ 장기)

"BM25 가 엉뚱한 scene 을 seed 로 잡음" — embedding backbone 또는 query rewriting 필요. 큰 프로젝트. 접근 가능 sub-task:
- (C1) Mac 환경 (sharp 작동) embedding 기반 shard retrieval 테스트
- (C2) inferDomain 으로 query scope prior 좁히기
- (C3) query rewriting — LLM 으로 query 확장 후 BM25 재시도

### D. H1 Usage tracking (★★)

"유동인구" 실체화. scene 활성 빈도로 boost. `task #30`.
- `Scene.accessCount` · `lastAccessedAt` 필드
- resolveContext 시 활성 scene 카운트 증가
- rerank 에서 "자주 활성" scene 에 약한 bonus

### E. 500Q Full 검증 (★)

60Q → 500Q 확장. 비용 ~$25, 시간 ~2.5h. γ 가 large-N 에서 유지되는지. production default 전 필수 단계지만 방향성 바뀔 가능성 낮음.

---

## 3. 코드 Entry Points

### 이번 세션 신설
- `src/engine.ts`:
  - `DistrictRegistry` (`findOrAdmitDistrictUnit` · `_admitToDistrictUnit` · `_openNewDistrictUnit`) — Phase I
  - `sceneAdj` · `sceneTokenCache` · `sceneAnchorShards` · `buildSceneNetwork` — Phase II
  - `resolveContext` handoffMode 4 modes (all / anchor / beta / gamma, default gamma)
  - `setDistrictMode` · `setScenePropagation` · `getDistrictRegistrySnapshot` · `getSceneNetworkSnapshot` · `getSpatialFlowSnapshot`
- diagnostics:
  - `diagnose-retrieval-quality.ts` — hit@k per mode (sp · handoff sweep 지원)
  - `diagnose-spatial-flow.ts` — A' 공간 흐름 진단
  - `diagnose-domain-street.ts` — 시 + street 조합 진단
  - `diagnose-lpa-sweep.ts` — LPA edge threshold sweep (실패 확인)
  - `diagnose-scene-state.ts` — scene cluster 상태
  - `diagnose-scene-network.ts` — sceneAdj 원자재 진단
  - `diagnose-gamma-failures.ts` — γ improved/regressed/failure 분해

### Deprecated / 재위치 대상
- `searchShardsWithAddressHint` — dead path
- `searchShardsWithStreetWalk` · `searchShardsWithDongScope` · `searchShardsWithDistrictScope` — 레거시 실험 branches
- `Scene.anchorShardIds` (engine 캐시만 존재) — 정식 승격 필요시 B1

---

## 4. 진행 추천 순서 (한 세션 분량)

```
Step 1: Citation 시스템 실구현 (90 분)
  - ResolvedContext.citations 타입 정의
  - resolveContext 에서 채움 (scene id + shard ids + score)
  - prompt-renderer 에 [scene#N] 마커 지원
  - sandbox smoke 테스트

Step 2: V3 prompt variant + 60Q A/B (60 분)
  - P2_beta_v3: scene-grouped shards 형식
  - Mac: 60Q × P2β V1 vs V3 = 120 trial (~$1.2)
  - 결과 분석

Step 3: DistrictUnit citation label 격하 (30 분)
  - districtMode='off' 유지
  - citation payload 에 districtId label 만
  - 코드 유지, 비활성화만
```

---

## 5. 주의사항

- **sharp 없는 sandbox embedding 실패는 정상.** BM25 fallback 작동.
- **MCP 서버 재시작 필요한 변경 식별.** types.ts 스키마 변경 시.
- **TaskList 확인** — #37 · #40 등 완료. overlap 방지.
- **γ 검증 재증명 불필요.** 새 실험은 Phase III 주제 (citation / usage / V3) 집중.
- **자기장/propagation 개념 쓰지 말 것.** 검증 실패 확정. scope filter 로 대체.
- **shard vs node 구분.** shard = 노드 조합 의미 덩어리, node = chunk atomic.

---

## 6. 오픈 질문 (다음 세션에서 사용자와 논의)

1. **Citation granularity** — shard 단위 vs scene 단위 vs 둘 다
2. **V3 prompt 의 scene header 형식** — summary 그대로? compressed digest?
3. **4 Q structural miss 의 투자 방향** — embedding backbone (큰 변경) vs query rewrite (간단하나 LLM 비용) vs 받아들임 (DOSI 상한 95% 인정)
4. **구 (DistrictUnit) 처리** — citation 용 유지 vs 완전 폐기

---

## 7. 실험 기록 파일

결과 MD 들: `benchmark/results/ablation/ablation-2026-04-18T*.md`

핵심:
- `ablation-2026-04-18T08-04-42-815Z.md` · `T08-19-42-411Z.md` — 초기 Pilot (baseline)
- `ablation-2026-04-18T09-50-36-585Z.md` — Phase I 3-way A/B (720 trial)
- `ablation-2026-04-18T14-28-01-667Z.md` — **Phase II γ 검증** (480 trial, 이 세션의 핵심 증거)

Diagnose 결과: `benchmark/results/diagnose/`

---

## 부록: 검증된 원칙 (복제 금지)

| 원칙 | 증거 |
|---|---|
| scene = scope filter (not propagation) | Phase II QA ablation · Binary +2.1pp |
| shard 원문 보존 필수 | V4 anchor centroid −62pp |
| DOSI 기여축 = ranking precision | γ hit@5 변화 0 · rank-1 개선 1 Q → Binary +1.7pp 증폭 |
| LPA node-level 는 이 데이터 부적합 | edge threshold sweep 전부 1 덩이 |
| 구 (DistrictUnit) retrieval 영향 0 | 3 모드 108 cell identical |
| 자기장 propagation 기각 | γ·1hop < γ·off |

끝.
