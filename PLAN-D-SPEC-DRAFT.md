# Plan D 구현 스펙 (2026-04-19 user confirmed · 구현 착수)

> 작성: 2026-04-19
> 범위: "LLM 이 분석한 맥락 → 공간체계 자동 배치 → 주소 기반 즉시 회상" 의 연결 레이어
> 원칙: ARCHITECTURE.md §개발규칙 절대 원칙 1-4 준수. 구조 재작성 금지, 기존 파이프라인에 배선 추가.
>
> **확정 결론 (user 2026-04-19):**
> - LLM 은 chunk 에서 **city + district (+ character)** 만 출력. Scene 은 LLM 이 이름 짓지 않음.
> - **Scene = edge + 자기장 기반 계산** (Plan E 영역, 이번 세션 scope 아님).
> - District id = 기존 `{domain}-gu-N` 유지. 자연어 이름은 `DistrictUnit.character` 로만 노출.
> - `DOSI_DOMAIN_INFERENCE='llm'` 이면 districtMode 자동 활성 (env 중복 없이 일관).

---

## 0. 진단 — 왜 지금 공간이 "맥락 인덱스" 로 작동 안 하나

인프라는 이미 다 있음. 끊긴 곳은 한 군데:

| 장치 | 상태 | 끊긴 지점 |
|---|---|---|
| `address.ts` · `addressDecay` | 활성 (engine.ts:198) | 노드 `address.districtId` 가 비어 있으면 fallback 경로 안 탐 |
| `DistrictUnit` · `character` | 코드 완비 | `districtMode='off'` default → 함수 자체가 호출 안 됨 |
| `DomainRegistry` | 활성 (LLM mode 에서) | embedding centroid 만 보유, 공간 좌표 개념 없음 |
| `placement.ts` · `placeByEmbedding` | 활성 | 가장 유사한 기존 노드 근처에만 배치. LLM 의 "이게 어떤 성격의 맥락인지" 를 쓰지 않음 |
| `domain-inferer.ts` · `inferDomainName` | 활성 | 시(domain) **이름만** 출력. 구(detailed) · character · modality 없음 |

결과적으로 노드는 좌표 중앙 (xRange 0.44-0.55) 에 몰려 있고, address 는 `{domain}` 만 있어서 `addressDecay` 가 "같은 시 (0.50)" / "다른 시 (0.30)" 두 단계로만 작동. 주소가 맥락을 세분화하지 못함.

## 1. 이번 세션 목표 (이 스펙의 Scope)

**"LLM 이 청크를 읽고 → 맥락 구조 정보를 내놓고 → 엔진이 그걸 공간 주소·좌표로 즉시 번역" 하는 **단일 레이어**를 완성.**

Non-goals (다음 세션):
- Scene 형성 알고리즘 변경 (자기장 · Louvain · watershed 는 Plan E).
- γ 역전 해결 (scene 형성 바뀌어야 함).
- 500Q 검증.

## 2. LLM 출력 스키마 확장 (domain-inferer.ts)

현재: `inferDomainName(text) → string` (1-2 단어 시 이름만).

변경: `inferSpatialContext(text) → SpatialContext`

```ts
interface SpatialContext {
  /** 시 — broad 범주, 1-2 단어. 기존 `inferDomainName` 결과. 예: "transportation" */
  city: string;
  /** 구 — detailed subtopic, 2-3 단어. LLM 이 "같은 시 안에서 어떤 결" 인지 지정.
   *  예: city="transportation", district="bike maintenance".
   *  같은 district 문자열은 같은 DistrictUnit 으로 모임 (이름 매칭 1차, embedding 2차). */
  district: string;
  /** character — 한 문장 symbolic digest. "이 맥락이 무엇인가" 를 압축.
   *  DistrictUnit.character 에 저장, 프롬프트 노출. 예: "자전거 정비 · 체인·브레이크 주기적 점검".
   *  DOSI 가 scene summary 를 BM25 로 쥐어짜는 대신 LLM 이 직접 명명. */
  character: string;
}
```

**LLM 호출 횟수:** 기존과 동일 (chunk 당 1회). 출력 토큰만 5 → ~30 토큰 증가. 비용 ≈ $0.0001/shard (무시 가능).

**프롬프트 원칙 (system prompt 수정):**
- 기존 broad-bucket 가이드 유지 (city).
- district 는 "같은 city 안에서 의미가 살짝 다른 갈래" — 사용자 자연어 그대로.
- character 는 한글 한 문장 또는 영문 한 문장, 10-25 단어.

**Fallback chain:** LLM 실패 → `{city: keywordInferDomain(text), district: 'general', character: ''}`. 나머지 로직은 character 비어도 동작.

**Env / opt-in:** 기존 `DOSI_DOMAIN_INFERENCE='keyword'|'llm'` 그대로. `llm` 모드에서만 확장 스키마 사용. keyword mode 는 이전 동작 유지.

## 3. DomainRegistry 확장 — 공간 영역 필드 추가

```ts
interface DomainEntry {
  id, name, centroid, memberCount, createdAt, lastActiveAt, intraVariance,
  // 🆕 공간 영역
  spatialCenter: [number, number];   // (cx, cy) ∈ [0.05, 0.95]²
  spatialSumX: number;                // Welford-style running sum of x
  spatialSumY: number;
  spatialSumX2: number;               // for stdev
  spatialSumY2: number;
}
```

**신규 domain 생성 시 center 할당:**

```
if domain 수 == 0:
  center = (0.5, 0.5)
else:
  candidates = 후보 좌표 24 개 (Poisson-disk 또는 정육각 grid)
  center = 기존 도메인 센터들로부터 min distance 가 최대인 후보
  단, 최소 간격 0.08 미만이면 "가장 가까운 기존 center + jitter 0.04" 로 fallback
```

공식 "1/sqrt(N+1)" 은 사용 안 함 (리뷰에서 지적한 기하 불가능성). 반지름은 **실측 분산에서 derive**, 공간은 overlap 허용.

**shard 배정 (기존 `assign` 호출) 시 좌표 누적:**
```ts
// 새 shard 의 좌표가 이미 결정된 상태에서 호출
registry.attachSpatial(domainId, x, y);
  // spatialSumX/Y/X2/Y2 갱신 → spatialCenter, spatialRadius 재계산
```

**consolidate (merge) 시:**
```
merged.spatialCenter = 가중평균 (weight = memberCount)
merged.spatial*Sum 들은 단순 합산
```

**반지름 derive (on demand):**
```
radius(domain) = max(0.04, 2 × stdev(x, y))
  // 실측 분산 기준. 최소 0.04 는 jitter 여유.
```

반지름은 별도 저장 안 함, 필요 시 derive.

## 4. DistrictRegistry 경로 활성화 (기존 인프라 재사용)

**재작성 금지** — `engine.ts` 의 `districtUnits`, `findOrAdmitDistrictUnit`, `_openNewDistrictUnit`, `_assignToDistrictUnit` 전부 유지. 변경점은 두 곳만:

1. **`findOrAdmitDistrictUnit` 호출 조건 확장.**
   현재: `districtMode !== 'off'` 일 때만 호출.
   변경: `DOSI_DOMAIN_INFERENCE === 'llm'` 일 때 자동으로 `districtMode='similarity'` 로 승격 (단, env 가 명시되어 있으면 그 값 우선).

   구현 지점: engine.ts 생성자에서 `this.districtMode` 초기값 계산.

2. **`character` / `keywords` 주입 경로 변경.**
   현재: `_buildCharacterDigest(domain, keywords)` 가 programmatic digest.
   변경: `_openNewDistrictUnit` · `_assignToDistrictUnit` 가 LLM 의 `SpatialContext.character` · `district` 를 optional 인자로 받음. 있으면 그걸 character/name 으로 사용, 없으면 기존 keyword digest fallback.

   `DistrictUnit.id` 는 **기존 `{domain}-gu-N` 내부 slug 유지**. LLM 의 자연어 district 문자열은 `DistrictUnit.name` (또는 character) 로만 저장 → citation·formatAddress 에서 자연어 노출.

**District admission 매칭:**
- LLM 이 주는 `district` 문자열이 기존 DistrictUnit.keywords 또는 name 과 유사 → 흡수.
- 없으면 신규 개설.
- 이미 작동 중인 similarity threshold 로직 재사용 (`admissionThreshold=0.25` at `urban_plan`, 0 at `similarity`).

## 5. placement.ts 재설계 — LLM 맥락 주도 배치

**파이프라인:**

```ts
placeBySpatialContext(
  chunkText, city, district, character,
  domainRegistry, districtRegistry,   // 신규 의존
  existingNodes, existingEmbeddings
): [x, y]
```

**알고리즘:**

1. **시(city) 영역 center 획득** — `domainRegistry.getSpatialCenter(city)`. 없으면 신규 할당.
2. **구(district) sub-region 탐색** — `districtRegistry` 가 이 city 안에서 해당 district 의 기존 member 좌표 centroid 를 반환.
   - members 있음 → `subCenter = 그들의 centroid`, `subSpread = max(0.03, 0.8 × stdev)`
   - members 없음 (신규 district) → `subCenter = cityCenter + polar(r=0.4×cityRadius, angle=hash(district))`, `subSpread = 0.03`
3. **해당 sub-region 내부에서 cosine 미세 조정** (원칙 3 존중 — 공간은 힌트, cosine 이 main signal 유지):
   - sub-region 안의 기존 노드 중 embedding 최유사 것 → bestNode
   - bestNode 있음: `x,y = perturb(bestNode.x, bestNode.y, subSpread × 0.4)`
   - 없음: `x,y = subCenter + jitter(subSpread)`

좌표는 [0.02, 0.98] clamp.

**_bulkMode 경로 (engine.ts:3068)** 도 같은 함수 호출로 통일. 기존 "domain centroid + jitter" 는 cityCenter fallback 으로 자연 흡수.

**변경 전/후 의도 차이 (한 줄):**
- 전: "이 청크와 가장 비슷한 기존 노드 옆에 붙여라."
- 후: "이 청크의 시·구 영역을 먼저 찾고, 그 구역 안에서만 가장 비슷한 노드 옆에 붙여라."

## 6. 주소 저장 — 기존 경로 재사용

`engine.ts:3183` 이 이미:

```ts
this.store.updateNodeAddress(n.id, { ...addr, districtId });
```

을 수행. DistrictRegistry 가 활성화되면 즉시 `node.address.districtId` 가 채워짐 → `addressDecay` (engine.ts:198) 가 0.80/0.50/0.30 3-level 로 작동.

추가 변경 없음.

## 7. 환경변수 기본값 고정 (리뷰에서 지적)

`src/engine.ts:460-461` 수정:

```ts
admissionThreshold: parseFloat(process.env.DOSI_DOMAIN_ADMISSION ?? '0.78'),  // was 0.55
mergeThreshold:   parseFloat(process.env.DOSI_DOMAIN_MERGE   ?? '0.75'),  // was 0.85
```

도메인 registry 주석과 일치. 이전 세션의 "35 domain merge 효과 부족" 진단이 이 값 하에서 재현되는지 측정 가능해짐.

진단 스크립트 (`diagnose-spatial-health.ts`) 는 env snapshot 에 ADMISSION·MERGE 값을 반드시 기록하도록 수정 (재현성).

## 8. 검증 지표 — 각 변경마다

CROSS-SESSION-NOTE.md §workflow 요구:

1. `diagnose-retrieval-quality.ts` — hit@k / MRR 회귀 없음 확인 (원칙 3).
2. `diagnose-spatial-health.ts` — L1 domain 분포, L2 district count, centroid 분리.
3. `diagnose-node-street.ts` — coordinate bucketCoverage 증가 (현재 4) · topBucketRatio 감소 (현재 39.6%).

**성공 기준 (최소):**
- 노드 좌표 bucketCoverage ≥ 8 (중앙 몰림 해소).
- topBucketRatio ≤ 20%.
- hit@5 회귀 없음 (±0.5pp 내).
- citation 의 `domain·districtId` 둘 다 채워짐.

**정성 지표:**
- DistrictUnit.character 에 LLM 한 문장 자연어가 들어가서 `formatAddress` 가 "transportation시 · bike-maintenance구" 같이 출력.
- 같은 district 안에 들어간 shard 들이 실제로 의미상 가까운지 sample 검사.

## 9. 구현 순서 (권장 1일 분량)

1. (30분) env 기본값 0.78/0.75 로 수정 + diagnose JSON 에 env snapshot 기능.
2. (1시간) `SpatialContext` 타입 · `inferSpatialContext` 함수 · system prompt 확장 + fallback.
3. (1시간) `DomainRegistry` 에 spatial* 필드, `attachSpatial` · `getSpatialCenter` 메서드.
4. (1.5시간) `placement.ts` → `placeBySpatialContext` 재설계. bulkMode 경로도 통일.
5. (1시간) engine.ts 의 `storeMemoryChunked` 내부 chunk 루프에서 `SpatialContext` 수집 + `placeBySpatialContext` 호출 + `findOrAdmitDistrictUnit` 호출 시 LLM character 주입.
6. (30분) districtMode 자동 승격 로직 + DistrictUnit.id 포맷 확장.
7. (1시간) 진단 3종 돌리고 JSON 저장 + summary 기록.

## 10. 이 스펙이 하지 않는 것

- LPA street 재검증 — Plan E.
- **Scene 형성 알고리즘 변경 (edge + 자기장)** — Plan E. 이번 세션은 scene 을 **계산할 좌표·주소 공간** 을 깔아놓는 일까지.
- Rerank 축 튜닝 — Phase III.5.
- γ 역전 해결 — 분리 트랙.
- V3 prompt layout ablation — Phase III.5.
- LLM 이 scene 이름을 직접 짓는 것 — 구조상 금지. Scene 은 edge + field 에서 emergent.

---

## User 확인 결론 (2026-04-19)

1. **SpatialContext = city + district (+ character)** — LLM 은 공간 배치용 최소 정보만. Scene 은 edge + 자기장 으로 계산 (Plan E).
2. **District id = 기존 `{city}-gu-N`** 유지. 자연어 district 는 character/name 필드로만.
3. **districtMode 자동 활성** when `DOSI_DOMAIN_INFERENCE='llm'`. env 중복 회피.

→ 본 스펙 §9 순서대로 구현 착수.
