# PLAN D · 공간 영역 할당 체계 · 다음 세션 프롬프트

> 작성: 2026-04-19
> 이전 세션 완료: Phase III v1.0 + Stage 1 (BGE-large) + Plan C v2 (LLM domain)
> 다음 세션: **Plan D — 시/구/노드 영역 할당 + §15 자기장 scene 구현**

---

## ★ 새 세션에 바로 붙여넣을 프롬프트

```
DOSI Plan D 작업. 경로: ~/Desktop/agent-os/mcp-server/

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
★ 변경 착수 전 의무 명령 (workflow 원칙)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  작업 시작 전 반드시:
    grep -n "<키워드>" ARCHITECTURE.md CROSS-SESSION-NOTE.md \
                     NEXT-SESSION-PROMPT.md MOIM-*.md PLAN-*.md

  · 스펙 있음 → 그대로 구현. 임의 설계 금지.
  · 스펙 없음 → user validation 먼저, 구현은 그 다음.
  · 실험/진단 결과 = 반드시 JSON 영속 저장 (stdout only 금지).

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
지난 세션 핵심 (2026-04-18~19)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  · Phase III v1.0 완료: citation 시스템 · V3 prompt layout · query rewriter (LLM 포함)
  · Stage 1: embedding backbone MiniLM → BGE-large-en-v1.5 (hit@5 88.3→91.7%)
  · Plan C v2: chunk-level LLM domain · broad prompt · merge 0.75
      (v1 은 shard-level 강제 통일로 원칙 4 위반 → rollback, v2 는 chunk 분산 유지)
  · L1 (시) 77.5% general → 2% 달성. 다만 노드 좌표가 여전히 중앙 몰림.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
필독 문서 (grep first!)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  1. PLAN-D-SESSION-PROMPT.md (이 파일, 아래 본문)
  2. CROSS-SESSION-NOTE.md § 2026-04-19 workflow 원칙 (필수)
  3. ARCHITECTURE.md §15 (자기장) · §14.5 (DOSI 정체성) · §17 (Stage 1 결과)
  4. benchmark/results/spatial-health/*.json (L1 domain 진단)
  5. benchmark/results/node-street/*.json (L0/L3 진단 · LPA 1 덩이 원인)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
건들지 말 것 (Phase II-III 검증 완료)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  · handoffMode='gamma' default
  · scenePropagation='off'
  · districtMode='off' (D3 에서 재활성화 검토)
  · buildSceneNetwork cutoff 0.10
  · BGE-large-en-v1.5 default
  · DOSI_DOMAIN_INFERENCE='keyword' default (llm 은 opt-in)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MOIM 경계 (반복 강조)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  · 이 저장소 = DOSI 전용. MOIM (답변 생성) 은 다른 세션.
  · DOSI 검증은 retrieval 지표 (hit@k · MRR · Recall).
  · QA Binary/Halluc 는 DOMO 통합 지표 — LLM variance 섞임.
  · DOSI 변경 후 hit@k 는 그대로이고 QA 만 변하면 = LLM 영향.
  · MOIM-INTERFACE-SPEC.md · MOIM-TO-DOSI-HANDOFF.md 인터페이스 변경 금지.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SaaS 목표 (성능 지표)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  · Tier 1 (달성): hit@5 90%+ · BGE-large 현재 91.7%
  · Tier 2 (목표): hit@5 92-94% · reranker · Phase IV · HyDE
  · Tier 3 (차별화): hit@5 94%+ · citation + 자연어 domain + 공간 structure
  · 현재 Plan D = Tier 3 차별화 인프라 (공간체계 작동)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Plan D 목표 — 공간 구조 (영역 할당) 만
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  D1 · DomainRegistry 에 spatialCenter/radius 추가 (시 영역 할당)
  D2 · placement.ts 재설계 (노드 = 시 영역 내 embedding 세부 위치)
  D3 · DistrictUnit 재활성화 (LLM detailed name → 구 sub-region)
  D4 · 엣지 구축 재검토 (영역 기반 cross-shard edge 재설계)
  D5 · Street LPA 재검증 (엣지 위에 LPA/Louvain 재측정)

  ⚠ Scene 추출 방법론 (자기장 field intensity · §15) = Plan D 범위 밖.
     영역 구조 (D1-D5) 완성 후 Plan E 로 분리.

  D1+D2 부터 시작. D3-D5 는 D1+D2 검증 후.
  각 단계마다 diagnose-* 로 실측 · 영속 저장 (benchmark/results/).

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
열린 중간 상태 (세션 이전 시 확인)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  · src/engine.ts 의 LLM domain inference = Promise.all 병렬화 완료 + Mac 검증 완료
  · Plan C v2 + broad prompt 최종 수치:
      general 77.5% → 1% · 35 domain (top-10: food/transportation/work/software/gardening/...)
      bonus: street LPA 1 → 4 덩이 자연 분화 (D4 엣지 재설계 전 측정 필요)
      영속: benchmark/results/spatial-health/spatial-health-2026-04-19T08-19-54-333Z.json
  · 잔여 문제: 35 domain 은 여전히 많음 (tail 25개 가 1-shard) · consolidate merge 효과 부족
      DOSI_DOMAIN_MERGE 낮추기 or LLM prompt 2-tier (broad + detailed) 고려
  · L3 (street) LPA 는 이미 1 → 4 자연 분화. Plan D D4 엣지 재설계 전 baseline 재측정 먼저.
```

---

## 1. 현재 확정 상태 (이전 세션 종료 시점)

### 공간체계 4-층 실측

**Mac 실측 (2026-04-19T14:42, BGE-large, Plan C v2 + broad prompt, 60Q):**

| 층 | 상태 | Mac 수치 |
|---|---|---|
| L1 시 (domain) | broad prompt 후 수렴 — top 10: food · transportation · work · software · gardening · travel · health fitness · housing · community service · entertainment | **35 domain** · max 12.7% · general 1% · top-10 coverage 71% |
| L2 구 (district) | off (재활성화 Plan D D3 예정) | 0 |
| L3 길 (street LPA) | ★ broad domain 효과로 자연 분화 | **1 → 4 street** · 13 인접 edge (이전 0) |
| L4 scene | BM25 overlap 기반 | 22 · singleton 45% · intra-Jaccard 0.164 |
| **기타** | rebuildSpatial centroid | **35개 시 centroid, 226개 동 centroid** (Plan D D1 원재료 이미 생성됨) |

**영속 기록:** `benchmark/results/spatial-health/spatial-health-2026-04-19T08-19-54-333Z.json`
**로그:** `benchmark/results/spatial-health/domain-inference-llm-2026-04-19T14-42-40.log`

### Retrieval 수치

| metric | MiniLM | **BGE-large (current default)** |
|---|---:|---:|
| hit@1 | 70.0% | **81.7%** (all) / 80.0% (γ) |
| hit@5 | 88.3% | **91.7%** |
| MRR | 0.774 | 0.848 |
| Recall | 77.8% | 86.1% |

### γ 역전 현상 (해결 안 됨)

BGE 환경에서 γ 가 hit@1 을 all 보다 낮춤 (-1.7pp). MiniLM 에선 +1.7pp 였음.
가설: scene scope filter 가 BGE 정확도 위에서 noise 로 작용.
Plan D D4 (자기장 scene) 가 해결책 후보.

---

## 2. Plan D 5 단계 상세

### D1 · 시(domain) 영역 할당

**현재 문제:**
- 24 domain label 은 다양하나 공간 좌표상 섞여 있음
- placement 가 "가장 유사한 이웃" 위주라 domain 경계 무시

**구현 스케치 (src/domain-registry.ts 확장):**

```ts
interface DomainEntry {
  id, name, centroid, memberCount,
  createdAt, lastActiveAt,
  // 🆕 공간 영역
  spatialCenter: [number, number],   // (cx, cy) ∈ [0,1]²
  spatialRadius: number,              // 해당 영역 반경
}

// 신규 domain 생성 시:
//   1. 기존 domain 의 spatialCenter 들과 거리 최대인 빈 영역 탐색
//   2. 초기 radius = 1.0 / sqrt(domain 수 + 1) (domain 늘수록 축소)
//   3. 기존 영역 내부로 배치 안 됨 (최소 간격 유지)

// Merge consolidate 시:
//   1. 두 영역 병합 — center 는 가중 평균
//   2. radius = max(두 radius, 실제 member 분포 stdev)
```

**검증:**
- `diagnose-spatial-health` 의 L1 에 spatial center/radius 로그 추가
- `diagnose-node-street` 의 N2 coordinate bucket 재측정 — domain 별 분산 확인

### D2 · 노드(키워드) 배치 재설계

**현재 placement.ts:**
```ts
// 가장 유사한 기존 노드 근처 + spread 0.02~0.10
// domain 은 sim × 1.1 boost 만
```

**변경:**
```ts
export async function placeByEmbedding(
  chunkText: string,
  domain: string,
  domainRegistry: DomainRegistry,  // 🆕
  existingNodes: GraphNode[],
  existingEmbeddings: Map<string, Float32Array>
): Promise<[number, number]> {
  // 1. 시(domain) 영역 가져옴
  const region = domainRegistry.getSpatialRegion(domain);
  //    없으면 (어떻게 추가되지 않음) 전체 공간 fallback
  
  // 2. 같은 domain 의 기존 노드들 중 가장 유사한 것 찾음
  const domainNodes = existingNodes.filter(n => n.domain === domain);
  const bestNode = findMostSimilar(chunkText, domainNodes, existingEmbeddings);
  
  // 3. 배치: region 반경 상대 spread 로 세부 좌표
  if (bestNode) {
    const relSpread = region.spatialRadius * (0.2 + (1 - bestSim) * 0.4);
    return perturb(bestNode.x, bestNode.y, relSpread);
  }
  
  // 4. fallback: region center + jitter
  return perturb(region.spatialCenter[0], region.spatialCenter[1], region.spatialRadius * 0.3);
}
```

**검증:**
- `diagnose-node-street.ts` 의 N2 — bucket coverage 증가 · spread 증가
- max bucket 점유 < 15% (이전 39.6%)
- domain 별 좌표 중심 분리 시각화

### D3 · 구(district) 재활성화

**현재:**
- `districtMode='off'` default — retrieval 영향 0
- DistrictUnit 구현 있지만 사용 안 됨

**변경:**
- LLM 이 chunk 마다 준 detailed name (예: "bike maintenance") 을 **구** 로 저장
- 시(domain) 는 broad (예: "transportation"), 구는 detailed
- Citation chain: shard → scene → 구 → 시 계층 노출

**새 설계:**
- chunker 가 LLM 에 2-tier 출력 요청:
  ```
  broad domain (시) : 1-2 words
  detailed subtopic (구) : 2-3 words
  ```
- 또는 shard-level 에서 broad 1 call, chunk-level 에서 detailed N calls (병렬)

**구현 스케치:**
- `DistrictRegistry` (DomainRegistry 유사) 추가
- 시 영역 안에서 구 배치 (sub-region)

### D4 · 엣지 구축 재검토 (영역 기반)

**현재 문제 (sandbox 실측):**
- cross-shard edge 97.8% · 평균 degree 87.2 · isolated node 50%
- 기준 "공통 word 3자 이상 ≥ 1" 너무 느슨 — full mesh

**변경 방향:**
- IDF 가중 overlap — 흔한 단어 (the, and, one) 가중 0, rare 단어만 카운트
- 또는 공통 word ≥ 2 (단순 상향)
- 또는 embedding cosine edge 대체 (BGE-large sharp 가동 시)
- Edge weight 를 좌표 거리 반영 (같은 영역 node 간은 가중 ↑)

**구현 지점:** `engine.ts` storeMemoryChunked 의 cross-shard edge 구축 루프

**검증:**
- `diagnose-node-street.ts` 재측정 — isolated node 감소 · cross-shard edge 비율 감소
- degree 분포 — top-5 가 자연 분포인지

### D5 · Street LPA 재검증

**현재 (sandbox):**
- 1 street (완전 수렴)
- cross-shard edge 97.8% (over-connected)

**D1-D4 후 기대:**
- 노드가 domain 영역으로 분산 → cross-shard edge 가 same-region 에 집중
- LPA / Louvain 이 domain/district 경계 반영 community 형성

**측정:**
- street 수가 domain 수와 유사 비율
- 인접 edges > 0
- 필요 시 Louvain 전환 (weighted community detection)

---

### ⚠ Plan D 범위 밖 — Plan E (후속 세션)

**Scene 추출 방법론.** 공간 영역 구조 (Plan D) 이후에 scene 을 **어떻게** 추출하느냐:

| 방법 | 문서 근거 | 상태 |
|---|---|---|
| BM25 summary overlap (현재) | §14.4 γ 검증 | default · retrieval 상한 (54/60 hit@5) |
| 자기장 field intensity | §15.5 | 미구현 · Plan E 후보 |
| Louvain weighted community | §15.8 방향 A | study-field-embedding.ts 있음 |
| Watershed on field map | §15.3 | 미구현 |

자기장 = "공간에서 scene 을 추출하는 방법론". Plan D 가 완성한 영역 구조 위에서
여러 알고리즘 비교 · 최선 선정. Plan E 시작 조건 = Plan D 검증 완료.

---

## 3. 검증 인프라 (이미 존재)

```
benchmark/ablation/
  diagnose-spatial-health.ts    — L1-L6 전수
  diagnose-node-street.ts       — L0 (node) · L3 (street)
  diagnose-retrieval-quality.ts — hit@k · MRR
  diagnose-gamma-failures.ts    — γ improved/regressed
  study-field-embedding.ts      — Phase IV pilot · D4 기반

benchmark/results/
  spatial-health/*.json         — L1 시 분포
  node-street/*.json            — L0 좌표 · L3 LPA
  diagnose/*.json               — retrieval 지표
```

**매 변경 후 자동 저장 convention 구축 완료 (2026-04-19).**

---

## 4. 주의

1. **큰 변경 전 문서 grep 필수**
   ```
   grep -n "<keyword>" ARCHITECTURE.md CROSS-SESSION-NOTE.md NEXT-SESSION-PROMPT.md MOIM-*.md
   ```
2. **설계 변경 = spec 먼저 합의**, 구현은 그 다음
3. **각 단계 검증 · 영속 저장 필수** — stdout only 금지
4. **MOIM 경계 준수** — 답변 생성 로직 금지
5. **건들지 말 것 (Phase II-III 확정)** 재확인

---

## 5. 이전 세션 열린 과제

- **LLM domain inference 병렬화** — 2026-04-19 수정 (`Promise.all`) · 검증 대기
- **broad prompt Mac 측정** — 중단됨. 재실행 후 domain 분포 확인
- **γ BGE 재측정** — D4 이후 rerank-sweep 으로
- **V3 QA ablation** — 이미 수치 (Binary +1.7pp, Halluc -1.7pp). 재현 · 500Q 확장 대기

---

끝.
