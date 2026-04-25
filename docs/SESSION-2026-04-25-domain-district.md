# Session 2026-04-25 · Domain redesign (embedding) + District structural (§4.0c 변종 A peak)

> 오늘 세션 흐름: 어제 product mode 후보 → keyword domain 으로 1차 시도 (혼합 결과) →
> user pivot **"general 라인 없애 — 도메인은 동적 생성"** → embedding cluster domain 구현 →
> §4.0b 완전 실증 (single-session-user 회귀 회복) → district audit (§4.0d shortcut 잔재 확인) →
> entity / slot 변종 둘 다 구축 → multi-membership 버그 발견·수정 → **entity district 새 peak 74.9%**.

## 0. 결론 (TL;DR)

**§4.0b 완전 실증 + §4.0c 구조 변경 (변종 A) 으로 새 peak 달성**. 어제 67.5% peak 대비 **+7.4pp**.

### 핵심 수확

1. **Embedding domain (no-LLM dynamic cluster)** — `DOSI_DOMAIN_INFERENCE=embedding` 새 mode.
   `DomainRegistry.findNearest()` 추가, ingest 시 chunk embedding → cosine threshold 0.78 → 흡수/spawn.
   'general' fallback 자체가 발생 불가 → §4.0b 의 "general 22% noise" 원인 제거.
2. **Product mode 가설 완전 실증** — domain × scene 교집합 boost.
   keyword domain 에서는 single-session-user **−1.4pp 회귀** (general 22% false negative)
   → embedding domain 에서는 **+2.9pp 회복**. 동일 가설, 도메인 품질 차이가 결과 결정.
3. **District = entity (변종 A) structural 구현** — `DistrictRegistry` multi-membership.
   shardToDistrictUnit (단수) → shardToDistrictUnits (복수 Set Map). 한 shard 가 평균 19.76 entity-district
   에 동시 입주. cross-domain entity ratio **89.0%** — user §4.0c 비전 ("domain = entity 묶음, bottom-up") 강력 실증.
4. **rebuildSpatial multi-membership 보존 버그 fix** — 어제 §4.0d 의 "structural 변경 안 됐다" 문제
   의 잔재. address merge 시 districtIds (복수) 가 districtId (단수) 로 squash 되던 5 LOC 버그.
5. **Slot district (변종 B)** — (domain, slot) 페어로 district 분류 (place/time/activity/object/person).
   slot 분포 균형 잡힘 (어느 한쪽 80%+ 쏠림 없음). 단 retrieval gain 은 product 와 동등 (+1.2pp vs scene).

### 검증된 가설들

1. ✅ **§4.0b · domain × scene 교집합** — entity-precision 효과. multi-session +2.3pp r@5, +4.5pp r@1.
2. ✅ **§4.0b 함정** — keyword domain 의 general 22% 가 false negative 유발. embedding domain 으로 해소.
3. ✅ **§4.0c · scene = cross-domain emergent** 의 entity 버전 — entity 89% 가 ≥2 domain 등장.
4. ✅ **§4.0c 변종 A · district = entity (multi-domain tag, bottom-up)** — entity 가 ~500 정밀 카테고리로 작동.
5. ⚠️ **§4.0c 변종 B · slot template** — 분포 균형은 잡혔지만 retrieval signal 약함. slot 5개 카테고리는
    너무 거시적 (entity ~500 vs slot ~64). MOIM reasoning 쪽 효용은 별도 평가 필요.

### 누적 수치

```
어제 출발점:  keyword baseline @10k = 65.9%   · bar 70% FAIL (−4.1pp)
+ dict expand:                        66.6%   (+0.7pp)
+ scene boost mult=1.1:               67.5%   (+0.9pp · 어제 peak)
─── 오늘 ───
+ embedding domain · scene:           71.2%   (+3.7pp · domain redesign · baseline shift)
+ product (D×S 교집합):                72.8%   (+1.5pp · §4.0b 완전 실증)
+ entity district (multi-membership): 74.9%   (+2.1pp · §4.0c 변종 A · 새 peak ⭐)
vs slot district:                     72.4%   (-2.5pp from entity, slot 신호 약함)
─────────────────────────────────────────
누적 (entity peak):  65.9% → 74.9%  (+9.0pp)  · Bar 70% +4.9pp 여유 ✅
```

---

## 1. 세션 흐름

### 1.1 Product mode 1차 시도 (keyword domain)

어제 §4.0b 후보 그대로 구현 (engine.ts ~13 LOC). `DOSI_BOOST_MODE=product` 추가.
첫 측정 결과:
- combined Δr@5 = +0.1pp (flat)
- multi-session r@5 +2.3pp / r@1 +4.5pp · 가설 부분 실증
- **single-session-user −1.4pp 회귀** ❌

회귀 원인 추정 → §4.0b 노트의 "general 22% domain noise → false negative" 그대로 발생.

### 1.2 product-soft 시도 (general fallback)

shard domain 이 'general' 또는 unknown 이면 domain filter 면제 (sceneF 단독 boost) 하는 변형.
구현 (~10 LOC) 후 user 의 근본 지적:

> "domain 에 general 라인 없애고 더 theme 단어 세분하게 나눠. 주제별로 나누는데 왜 general 이 필요해"
> "도메인 갯수는 확정아니라 상관없어. null 이 왜 필요해? 관련된 도메인이 없으면 새로 만들면 되는데."

→ product-soft 는 workaround, 진짜 해법은 domain 자체 동적화.

### 1.3 Embedding domain 구현

기존 코드 audit: `domain-registry.ts` 가 user 비전 ("도메인 수 정해진 것 아님 / 데이터 쌓이며 새 domain 생성 / 비슷한 것끼리 모이고 split/merge") 그대로 docstring 에 적혀있고 `DomainRegistry.assign()` 도 이미 구현됨. 하지만 `DOSI_DOMAIN_INFERENCE=keyword` 모드가 이를 우회.

새 모드 `DOSI_DOMAIN_INFERENCE=embedding` 추가:
- ingest: chunk embed → `registry.assign(emb)` (suggestedName 없이) → cosine ≥ 0.78 흡수, 미만 spawn → chunk.domain = `dom-N`
- retrieval boost: `registry.findNearest(qEmb, 3)` 로 query 의 top-3 domain 추론
- LLM 호출 0$. 'general' fallback 자체가 발생 불가.

새 메서드 `findNearest(emb, k)` (domain-registry.ts +14 LOC).

### 1.4 §4.0b 완전 실증

embedding domain + product 측정:

| 지표 | 어제 (keyword+product) | 오늘 (embedding+product) | Δ |
|---|---|---|---|
| Combined Δr@5 | +0.1pp (flat) | **+0.7pp** | +0.6pp |
| **single-session-user** | **−1.4pp 회귀** ❌ | **+2.9pp 회복** ✅ | **+4.3pp 호전** |
| multi-session r@5 | +2.3pp | +2.3pp (유지) | 0 |
| variant=baseline TOTAL | 71.2% → 71.8% | 71.2% → **72.8%** | +1.0pp |

→ §4.0b 의 진짜 함정 = keyword domain 의 'general' 22% noise. embedding domain 이 그걸 0% 로 만들자
가설이 모든 query type 에서 작동.

### 1.5 District 구조 audit

user 요청으로 §4.0c/d 의 6 가지 structural 변경 점검:

| # | 변경사항 | 현재 상태 |
|---|---|---|
| 1 | DistrictRegistry entity-seeded (~500 districts) | ❌ 미구현 |
| 2 | shardToDistrictUnits (복수 MultiMap) | ❌ 단수 |
| 3 | node.address.districtIds (복수) | ❌ 단수 |
| 4 | Ingest: shard → entity 추출 → 다중 district | ⚠️ 부분 |
| 5 | Retrieval: query → entity → districts lookup | ⚠️ §4.0d shortcut 만 (extractEntityKeywords 직접, DistrictRegistry 무관) |
| 6 | 재ingest 필요 | N/A |

→ 어제 §4.0d 의 "솔직한 실패 기록" 그대로. user 결정: "제대로 구축해보자".

### 1.6 변종 A (entity) + 변종 B (slot) 구축

**Schema 변경 (types.ts)**
- `SpatialAddress.districtIds?: string[]` 추가 (단수 호환 유지)
- `DistrictUnit.kind / entityKey / domainTags / slot` 추가

**Slot taxonomy (chunker.ts +85 LOC)**
- 5 slot: place / time / activity / object / person
- `classifyKeywordToSlot(keyword)` — explicit set + 휴리스틱

**Engine 새 헬퍼 (engine.ts ~200 LOC)**
- `findOrAdmitDistrictUnits(shard, anchorNodes, llmHint): string[]` (복수 반환)
- `_admitEntityDistricts` — entity multi-membership
- `_admitSlotDistricts` — (domain, slot) 페어
- `addShardToDistrict` 헬퍼

**Retrieval (engine.ts)**
- `boostMode='district'` 새 분기
- entity 모드: query entity → entity-districts → shardIds 합집합
- slot 모드: (queryDomain, slot) → slot-districts

### 1.7 변종 A 1차 측정 — multi-membership 1.00 버그

```
District Registry: mode=entity · 401 units · 641 shards admitted
       avg memberships/shard: 1.00  ← ⚠️ 버그
       cross-domain entity ratio: 89.0%
```

baseline r@5 73.4% — product (72.8%) 대비 +0.6pp, scene (71.2%) 대비 +2.2pp. 효과는 있지만
**multi-membership 1.00** 이 비정상. 추적: `rebuildSpatial` 의 address merge 가 단수 districtId
만 보존하고 districtIds[] 를 squash. 어제 §4.0d 의 "structural 변경 안 됐다" 문제의 잔재.

### 1.8 버그 fix → 변종 A peak 74.9%

`rebuildSpatial` (engine.ts:1303~) 의 5 LOC 수정:

```diff
-  const existingDistrictId = nodesById.get(nodeId)?.address?.districtId;
-  const merged = existingDistrictId ? { ...addr, districtId: existingDistrictId } : addr;
+  const existing = nodesById.get(nodeId)?.address;
+  const merged: SpatialAddress = { ...addr };
+  if (existing?.districtId) merged.districtId = existing.districtId;
+  if (existing?.districtIds && existing.districtIds.length > 0) {
+    merged.districtIds = existing.districtIds.slice();
+  }
```

재측정 결과 (병렬 변종 A + B):

```
District Registry: mode=entity · 401 units · 641 shards admitted
       avg memberships/shard: 19.76  ✅ (1.00 → 19.76)
       cross-domain entity ratio: 89.0%
```

| variant | scene (71.2%) | product (72.8%) | **entity (변종 A)** | slot (변종 B) |
|---|---|---|---|---|
| baseline r@5 | 71.2% | 72.8% | **74.9%** ⭐ | 72.4% |
| baseline r@10 | 80.5% | 81.1% | **83.0%** | 80.8% |
| street r@5 | 71.5% | 72.8% | **75.2%** | 73.1% |
| anchor r@5 | 58.6% | 58.6% | **70.3%** (+11.7pp) | 67.2% |

**entity 가 anchor variant 에서 +11.7pp** 압도적 — multi-membership 으로 한 shard 가
여러 entity 에 lookup 되어 더 많이 retrieved.

---

## 2. 변종 A 가 변종 B 보다 좋은 이유

| 측면 | entity (A) | slot (B) |
|---|---|---|
| 카테고리 수 | ~500 (DOMAIN_KEYWORDS 항목별) | ~64 (12 domain × 5 slot) |
| 정밀도 | 높음 — `marathon` district 가 marathon 관련 shard 직접 lookup | 낮음 — `(health, activity)` 에 marathon · running · meditation 모두 들어감 |
| Cross-domain | 89% entity 가 ≥2 domain | slot 자체가 domain-internal partition |
| Multi-membership | avg 19.76 districts/shard | avg 3.69 districts/shard |

slot 은 §4.0c 비전대로면 retrieval 외 **MOIM reasoning** (slot inventory 를 prompt 에 노출해
"이 도메인엔 place/time/activity/object/person 이 있다" 같은 구조 정보 전달) 에서 가치 있음.
이 효용은 LongMemEval retrieval 벤치로는 측정 불가, MOIM 통합 후 별도 평가 필요.

---

## 3. 구조적 발견

### 3.1 'general' 22% 가 단순 통계 결함이 아니라 design fault

어제 §4.0b 의 "general noise" 가설이 product mode 회귀의 원인이라 추측만 했었는데, 오늘
embedding domain 으로 0% 로 만들었더니 회귀가 정확히 사라짐. 가설 → 인과 입증.

→ keyword DOMAIN_KEYWORDS 자체가 closed-set classifier 라 본질적 문제. embedding cluster 가
open-set 으로 풀어내는 자연스러운 해법.

### 3.2 Multi-membership 보존이 'structural 변경' 의 핵심

어제 §4.0d 에서 "structural 변경 없이 boost formula 만 추가하는 건 의미 없는 실증" 이라고
명시했는데, 그게 정확했음. 오늘 schema 만 바꾸고 `rebuildSpatial` 의 단수→복수 보존 안 시키니
avg memberships=1.00. 5 LOC 추가 후 19.76. **schema + persistence + rebuild 가 모두 multi-membership
인지를 일관되게 유지해야 진짜 작동.**

### 3.3 entity district 의 anchor variant +11.7pp

anchor variant 가 retrieval 의 "anchor node 직접 lookup" 경로인데 여기서 entity 가 가장 강함.
이유: anchor 는 query 의 핵심 노드만 매칭 → entity multi-membership 으로 연결된 shard 들이
더 많이 활성화 → recall 확장.

→ entity district 의 본질적 가치는 "shard 사이의 entity-level 횡단 연결". scene (cluster) 와
보완적이지 중복적 아님.

---

## 4. 구현된 사항 (오늘 commit 대상)

### 4.1 새 파일 / 신규 함수

- `src/chunker.ts` (+85 LOC) — `Slot` type, `SLOT_KEYWORDS`, `classifyKeywordToSlot()`
- `src/domain-registry.ts` (+14 LOC) — `findNearest(emb, k)`
- `scripts/compare-product-vs-scene.py` — 두 JSONL 의 per-type Δ 비교 + 자동 판정
- `scripts/diag-domain-registry.ts` — placeholder (DomainRegistry persistence 추가 시 활성화)

### 4.2 수정

- `src/types.ts` (+28 LOC) — `SpatialAddress.districtIds[]`, `DistrictUnit.kind/entityKey/domainTags/slot`
- `src/engine.ts` (+483 LOC, 핵심):
  - `boostMode = 'product' | 'product-soft' | 'district'` 추가
  - `domainMode = 'embedding'` 분기 (ingest + retrieval boost)
  - `shardToDistrictUnit` (단수) → `shardToDistrictUnits` (복수 Set Map)
  - `findOrAdmitDistrictUnits()` 복수 반환 + entity/slot 헬퍼
  - `addShardToDistrict()` multi-membership 헬퍼
  - `rebuildSpatial` districtIds[] 보존 fix (5 LOC, 핵심 버그)
  - `getDomainRegistrySnapshot()` · `getDistrictRegistrySnapshot()` 진단 accessor
- `src/test-retrieval-scale.ts` (+31 LOC) — ingest 후 domain · district 분포 출력

---

## 5. 재현 커맨드

```bash
cd ~/Desktop/agent-os/mcp-server
unset NODE_OPTIONS NODE_EXTRA_CA_CERTS
export DOSI_DOMAIN_INFERENCE=embedding   # ← 핵심 신규 모드

# scene baseline (embedding domain)
DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=scene DOSI_PER_QUERY_DUMP=/tmp/emb-scene.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-emb-scene-0425 --topk 10 --all-variants

# product
DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=product DOSI_PER_QUERY_DUMP=/tmp/emb-product.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-emb-product-0425 --topk 10 --all-variants

# 변종 A · entity district (peak)
DOSI_DISTRICT_MODE=entity DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=district \
DOSI_PER_QUERY_DUMP=/tmp/dist-entity.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-dist-entity-0425 --topk 10 --all-variants

# 변종 B · slot district
DOSI_DISTRICT_MODE=slot DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=district \
DOSI_PER_QUERY_DUMP=/tmp/dist-slot.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-dist-slot-0425 --topk 10 --all-variants

# 비교
python3 scripts/compare-product-vs-scene.py /tmp/emb-scene.jsonl /tmp/dist-entity.jsonl
```

---

## 6. 다음 세션 분기

- **NEXT-SESSION-VARIANT-A-DEEPENING** — entity district 더 파보기
  (NER vocab 확장 / mult sweep / entity+product 조합)
- **NEXT-SESSION-VARIANT-B-IMPROVEMENT** — slot 개선
  (slot taxonomy 세분화 / entity+slot 동시 boost / MOIM reasoning 통합)
- **NEXT-SESSION-SYSTEM-INTEGRATION-CHECK** — 오늘 변경분이 DOSI engine 시스템 전체에 제대로 반영됐는지 검증
  (citation · prompt rendering · MOIM 계약 · persistence · backward compat 등)

---

## 7. 세션 KPI

- Commits: ~5 (의미 단위 분할 예정)
- LOC changed: ~640 net additive
- LLM cost: $0 (pure embedding + measurement)
- Elapsed: ~6 시간 (구현 + 측정 + 진단)
- Primary outcome: **§4.0b 가설 완전 실증 + §4.0c 변종 A 새 peak 74.9% 달성**.
  multi-membership 버그 수정으로 어제 §4.0d 의 "structural 변경 안 됐다" 문제 해소.
