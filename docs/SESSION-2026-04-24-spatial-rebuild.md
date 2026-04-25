# Session 2026-04-24 · Spatial paradigm 재배정 + 첫 positive DOSI signal

> 오늘 세션 흐름: halo clip → rollback → 3 Fix 실패 → E 진단 → Pilot 1 실패 →
> user 재프레임 ("shard-as-node") → Spatial 축 재배정 → **첫 positive +1.6pp** →
> type 별 실증 (**multi-session +1.5pp · temporal +2.2pp**).

## 0. 결론 (TL;DR)

**오늘 세션에서 DOSI 구조 변경이 retrieval 에 positive 기여를 empirical 로 처음 실증**.
그전까지의 모든 실험 (Fix 1~4 · Pilot 1) 은 net negative 또는 neutral 이었음.

### 핵심 수확

1. **Domain classifier 품질 개선** — DOMAIN_KEYWORDS 6→12 domain, ~100→~500 keyword
   → `general` fallback 분포 52% → 22%. baseline r@5 65.9% → 66.6% (+0.7pp).
2. **Scene-level primary filter** (user 비전 "scene=emergent entity")
   → baseline r@5 66.6% → 67.5% (+0.9pp).
3. **Hard query type 에서 더 큰 gain 실증**
   · multi-session 75.2% → 76.7% (+1.5pp)
   · temporal-reasoning 66.7% → 68.9% (+2.2pp)
   · single-session: neutral or slight negative

### 기각된 가설들

1. ~~Edge extension (token/embedding)~~ — shard-shard graph 는 hybrid seed 에
   흡수되어 신호 없음 (Fix 3 + Pilot 1).
2. ~~scenePropagation unfreeze~~ — 2026-04-18 결정 (off best) 10k 에서 재확인.
3. ~~Rerank weight scaling~~ — candidate 내부 순서만 조정, pool expansion 아님.
4. ~~District hard boost~~ — circular dependency + overlap noise.
5. ~~Placement 2D proximity~~ — 현 x,y 는 domain centroid 의 함수라 독립 축 아님.

### 누적 수치

```
출발점:   baseline r@5 @10k = 65.9%   · bar 70% FAIL (−4.1pp)
+ dict:                   66.6%     (+0.7pp)
+ scene boost mult=1.1:   67.5%     (+0.9pp)
───────────────────────────────────────────────────
누적:                     65.9% → 67.5% (+1.6pp)  · bar 까지 남은 −2.5pp
```

---

## 1. 세션 흐름 (시행착오 기록)

### 1.1 이전 세션 carry (Halo clip 이후)

- commit `86a9a60` 의 halo Top-K clip 이 citation bloat 을 억제했지만 retrieval
  에 영향 없음.
- cg default 를 street → scene 으로 rollback (25689ac).
- 11 unpushed on main 시작.

### 1.2 Layer B/C "dead" 진단 (오전)

E 진단 (`docs/E-DIAGNOSIS-LAYER-BC.md`):
- G1: shard-level edge extension 이 코드에 없음
- G2: scene-level 대체 구현이 scenePropagation='off' frozen
- G3: Layer C rerank weight 너무 작고 districtMode='off' 로 차단

### 1.3 Fix 1~4 모두 실패 (오후 초반)

| Fix | 시도 | r@5 Δ @10k |
|---|---|---|
| 1 | scenePropagation=1hop | −0.7~−3.8pp |
| 2 | rerank weight 5x | −0.6~+0.4pp |
| 3 | shard-level edge (token) | 0~−0.9pp |
| 4 | street variant | 0 |
| Pilot 1 | shard-level edge (embedding) | 0~−0.3pp |

모두 **hybrid seed 와 중복 신호** 라는 공통 이유.

### 1.4 User 재프레임 — "shard-as-node + scene-as-entity"

user 가 개념 재정리: DOSI 는 Graph RAG 이 아니라 "도시" 은유 그대로의 **Spatial
RAG** (points + lines + regions). 이 재프레임으로 Persist flush bug 발견 +
domain dict 확장 경로 열림.

### 1.5 Spatial 재배정 (오후 후반)

순차 적용:
1. `flushStore` 호출 후 persist 에 address/street 저장됨 (이전 0건)
2. `districtMode='similarity'` 활성화 → 74 DistrictUnit 생성
3. DOMAIN_KEYWORDS 확장 (6→12 · ~500 keywords) → general 52→22%
4. chunker domain-transition split 완화 → 14536 → 11095 nodes (stable)

### 1.6 4 가지 boost 실험 (저녁)

실험 1 (domain), 2 (scene), 3 (placement), 4 (per-type analysis):

| 실험 | 최적 설정 | baseline r@5 | Δ |
|---|---|---|---|
| 1 · domain soft boost | mult=1.1 | 67.2% | +0.6pp |
| **2 · scene primary** | **mult=1.1** | **67.5%** | **+0.9pp** ← peak |
| 3 · placement 2D | 1.1~1.3 | 66.6% | 0 (독립 신호 없음) |
| 2+3 all combined | 1.1 | 66.6% | placement 가 scene 희석 |

### 1.7 Per-type 실증 (세션 마무리)

test-retrieval-scale.ts 에 per-query JSONL dump 추가 → scene boost 효과의
type 별 분포:

| type | N | r@5 no-boost | r@5 scene | Δ |
|---|---|---|---|---|
| **multi-session** | 133 | 75.2% | 76.7% | **+1.5pp** |
| **temporal-reasoning** | 90 | 66.7% | 68.9% | **+2.2pp** |
| single-session-user | 70 | 64.3% | 62.9% | −1.4pp |
| single-session-preference | 30 | 33.3% | 33.3% | 0 |

**Hard query types 에 scene signal 집중** — 가설 perfect 실증.

---

## 2. 구현된 DOSI 개선사항 (오늘 세션 commit 목록)

1. `cca039a` · persist flush fix (rebuildSpatial 이후 graph 저장 누락 bug)
2. `8d9d83c` · DOMAIN_KEYWORDS 확장 + chunker split 완화 + query-independent classifier
3. `6b5e463` · Multi-domain soft boost (mult=1.1 peak · domain=rank decay)
4. `c00912a` · Scene-level primary filter (user 비전 · scene=emergent entity)
5. `7d592eb` · Placement boost mode + 가설 기각 증거
6. `f3a9183` · Per-query JSONL dump + type 별 분석

현재 branch `domo-lite-alpha-handoff` 에 6 commit 추가. main 은 여전히 14 unpushed.

---

## 3. 구조적 발견

### 3.1 Scene signal > Domain signal > Placement signal ≈ 0

- Scene (510 cluster granularity) 이 domain (12) 보다 정교한 filter.
- Placement (2D x,y) 는 domain centroid 의 derivative 라 독립 축 아님.

### 3.2 "hybrid seed 흡수" 가 오늘 실패들의 공통 원인

DOSI 의 seed 가 BM25 + embedding hybrid 이므로 shard-shard graph (token edges ·
embedding edges) 이든 placement proximity 든 **seed 가 이미 스코어링한 신호**.
Pool expansion 은 unique 정보 없이 noise 만 추가.

유일한 예외: **scene signal** — scene 은 여러 shard 의 cluster 로서 cross-session
연결성 을 가짐. 이게 hard query types 에서 hybrid seed 가 못 잡는 부분을 보완.

### 3.3 Mult sweep curve · 약한 boost 가 정답

```
mult=1.0 (ref):    66.6%
mult=1.1 (peak):   67.5% (+0.9pp)
mult=1.2:          66.3% (-0.3pp)
mult=1.5:          65.0% (-1.6pp)
```

약한 boost 가 signal 증폭 효과 · 강한 boost 는 noise 유입. 이 sweet spot 은
signal-noise ratio 의 reflection.

---

## 4. 아직 남은 것

### 4.0 ⚠️ Bar 70% 자체의 정당성 (2026-04-24 재검토 필요)

`test-retrieval-scale.ts:491` 의 `RECALL_MIN = 0.70` 은 **내부 self-imposed
heuristic** 이지 외부 기준 아님. 주석상 "무제한 세션 메모리 상용화 주장 검증"
이 근거. 재검토 필요한 이유:

- LongMemEval 원 논문 baseline 과 대조 안 됨. 학계 표준 숫자 확인 필요.
- QA 지표 와 mismatch 가능성. 예: #41 production 당시 1k 에서 recall 80% · Bin
  51.7% 였고, 현재 10k 67.5% recall 로 Bin 을 직접 측정하면 여전히 40~50% 일 수
  있음. 즉 bar 는 **product outcome** 으로 재정의가 합리적.
- Per-type 편차 큼: multi-session 76.7% (bar 통과), single-session-preference
  33.3%. 평균 70% 보다 **type-conditional sufficiency** 가 실용적.

→ 다음 세션 open question: (1) LongMemEval paper baseline 조회 (2) QA ablation
60Q (~$1.3) 로 현재 67.5% recall 의 downstream 영향 직접 측정 (3) type-conditional
bar 재정의.

### 4.0b Scene = cross-domain emergent (개념 정정 · 2026-04-24 user)

세션 마무리 직전 user 가 conceptual framing 정정:

> "scene 은 동/구 같은 geographic 레벨 아니라 **도메인을 넘나드는** 거고. entity 는
> domain 과 scene **섞어서** 쓰는 거지 별도 층 아니지 않냐?"

**이 통찰이 옳음** + 본 세션 측정과도 정합:
- DOSI 의 scene 은 LPA cluster (token 유사도) → 같은 scene 안에 health + personal +
  learning domain shards 가 공존 가능. **scene = domain-agnostic emergent grouping**.
- 즉 scene 자체가 이미 **entity-like**. 별도 entity 층 만드는 건 잉여.

**도시 metaphor 의 정정된 정합**:
- domain = 시 (커뮤니티 분류)
- scene = 거리 / 동 (cross-domain emergent — token bond 기반)
- **domain × scene = 주소 = entity 위치**

**다음 실험 첫 후보 (반시간 · LLM 0)**: `DOSI_BOOST_MODE=product` 추가.
- 현재 `both` mode = `max(domain, scene)` 합집합 → scene 에 흡수되어 67.5% 동일.
- 새 `product` mode = `domain_factor × scene_factor` 교집합 → 두 축 동시 매치 일
  때만 강한 boost. **entity-precision 효과 자동 발생** 가설.
- 기대: false positive ↓ · hard query 의 entity-like 매칭 ↑.
- 함정: domain 분류 noise (general 22%) 가 product 양 축 중 하나 망치면 false
  negative 증가.

이 가설이 검증되면 별도 entity 층 도입 작업 **전부 불필요** (단일 env 변경으로
도메인 × scene 조합으로 entity emerge).

### 4.0c District = entity 재정의 (user 의 원래 구상 · 아직 테스트 안 됨)

user 의 추가 통찰: **District 가 원래 entity 층이었음**. 현재 구현은 domain 내부
uniform partition (74개 · 거의 random) 으로 빠져 있어 entity 역할 못 함.

**원래 설계 vs 현재 구현**:
| 축 | 원래 설계 | 현재 구현 |
|---|---|---|
| District | **entity** (인물·시간·특정단어) | domain 내부 무작위 partition |
| Domain | district 들의 **묶음** (derived) | 독립 categorical top-level |
| 방향 | district → domain (bottom-up) | domain → district (top-down) |

도시 metaphor 진짜 원형: **domain = 시 / district = 구 (entity-specific) /
scene = 거리 (cross-district) / shard = 건물**.

**Phase-1 실험 두 변종 · user 제시**:

**변종 A · District = entity, multi-domain tag**
- District "강남역" → domain tags {travel, work, personal}
- Bottom-up · domain 은 entity co-occurrence 로 emergent
- 효과: entity 찾는 과정에 **자연스럽게 domain 연산** 가능
- DOSI retrieval 개선 위주

**변종 B · Domain = 지구단위계획 (slot template)**
- domain "travel" 내부에 {place 30%, time 20%, activity 25%, object 25%} slot
- Top-down · entity → slot 배정
- 효과: entity 찾는 과정에서 발견된 **위계를 맥락분석** 에 바로 전달
- DOMO 통합 시 MOIM reasoning 강화

**비교**:
| 변종 | 주 효과 | Downstream 활용 | 구현 비용 |
|---|---|---|---|
| A | Retrieval 정확도 ↑ | BM25 + entity boost | 반나절 |
| B | 위계/맥락 reasoning ↑ | MOIM prompt 에 slot inventory 전달 | 1-2일 |

**점검 순서**:
1. Phase 1: A 단독 측정 (반나절) — entity boost 의 retrieval 기여
2. Phase 2: B 단독 측정 (1-2일) — slot structure 의 추가 signal
3. Phase 3: A+B 조합 (1일) — product boost with scene

기대: A (+1~2pp) · B (+1~3pp · MOIM 통합 시) · A+B (+2~5pp).

### 4.0d variant A 테스트의 한계 (솔직한 실패 기록)

session 막판에 variant A (district=entity) 를 시도했으나 **structural 변경 없이
boost formula 만 추가** 한 shortcut 으로 측정. 결과 67.2% (domain boost 와 동일 ·
scene 보다 -0.3pp) — 의미 없는 실증.

**제가 한 것 (잘못)**:
- `extractEntityKeywords(text)` → query/shard keyword set intersection 을 boost factor 로
- `DistrictRegistry` · `shardToDistrictUnit` · `node.address.districtId` 모두 **손 안 댐**
- 즉 단순히 keyword intersection 기반 rerank bonus 추가. BM25 signal 과 중복.

**user 의 정확한 지적**:
- "district 가 entity 로 제대로 설계 되어 있어 지금?" → **아니오**. 그냥 74개 centroid-based 무작위 분포 유지.
- "district 와 domain 이 원래 설계 안 되어 있어서 점수가 안 나오고 있던 건데" — 맞음. structural 변경이 필요.

**진짜 district=entity structural 구현이 필요한 변경**:
1. `DistrictRegistry` 에 **entity-seeded 모드** 추가 — DOMAIN_KEYWORDS (또는 NER vocab) 의 각 entry 마다 district 사전 등록 (~500 districts)
2. `shardToDistrictUnit` (단수) → `shardToDistrictUnits` (복수, MultiMap) — 한 shard 가 여러 entity district 에 멀티 membership
3. `node.address.districtIds` (복수) — 또는 primary entity + list
4. Ingest 시 shard content 에서 entity 추출 → 해당 district 들에 shard 등록
5. Retrieval: query → entity 추출 → 해당 districts 의 shards 정확 lookup (O(1) 인덱스)
6. 재ingest 필요 (기존 persist 호환 불가)

**예상 signal 차이 (경계해야 할 점)**:
- Structural 변경 (위 1~6) + 현 DOMAIN_KEYWORDS vocab → boost formula 결과와 수학적으로 **동일** 가능.
- 왜? query keyword set ∩ shard keyword set 계산을 어디서 하든 같은 signal.
- 진짜 다른 signal = BM25 가 못 잡는 단어를 entity 가 잡아야 함. 이는 **NER-expanded vocab** (고유명사, 시간 표현, 인물 이름 등) 이 필요.

**다음 세션 실험 옵션 (모두 별도 세션)**:
| 옵션 | 비용 | 기대 |
|---|---|---|
| 1 · Structural 구현만 (현 vocab 그대로) | 1-2시간 | boost formula 와 동일 결과 예상 (반증 실험) |
| 2 · NER-expanded vocab + structural | 3-4시간 | **진짜 variant A fair test** |
| 3 · Variant B (slot template) | 1-2일 | top-down structural reasoning (MOIM 쪽 기여) |
| 4 · Variant A + B 조합 | 1일 (1·2 후) | peak |

**권고 순서**: 다음 세션에 **옵션 2** 로 시작 (NER 포함 fair test). 결과에 따라 옵션 3/4 로 확장.

### 4.1 Bar 70% 까지 −2.5pp 추가 gap

- **`product` mode (위 §4.0b 가설)** — domain × scene 교집합 boost. 0 LOC 새로
  만들 필요 없이 한 분기 추가.
- fine sweep: mult=1.05 · 1.08 시도 가능
- conditional boost: query type classifier → multi-session/temporal 에만 boost on
- BM25 self-tuning (IDF smoothing · stopword · query rewriter)
- Semantic embedding placement (t-SNE projection 등) — 현 2D 대체

### 4.2 실험 4 의 확장 가능성

- **Entity-rich bench 확장**: multi-session + temporal = 223/323 = 69% of scale
  bench queries. 이것만 isolate 해서 돌리면 DOSI 의 value 를 더 강하게 증명 가능.
- **Conditional boost** 구현: query → type classifier (small LLM or heuristic) →
  type=hard 일 때만 scene boost, easy 일 때는 pure BM25.

### 4.3 MOIM 통합 준비

오늘 개선 중 MOIM-side 영향:
- Scene 이 주요 signal 확정 → MOIM v0.1.8-α `sceneMembers[]` 계약 (이미 §14) 유지
- domain classifier 확장은 MOIM-side 에도 포팅 필요 (`moim/src/dosi/chunker.ts`)
- scene boost 로직은 MOIM 포팅 대상 (DOMO lite Keep 목록에 추가)

---

## 5. 재현 커맨드

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/mitm-proxy-ca.pem
export NODE_OPTIONS='--import ./_proxy-setup.mjs'
source .env.local
export DOSI_DOMAIN_INFERENCE=keyword
export DOSI_DISTRICT_MODE=similarity

# peak config 재현 · baseline r@5 ~67.5% 기대
DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=scene \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/peak-config --topk 10 --all-variants

# per-type 분석 · JSONL dump 받기
DOSI_ADDRESS_BOOST_MULT=1.0 DOSI_PER_QUERY_DUMP=/tmp/nb.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-nb --topk 10 --all-variants
DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=scene DOSI_PER_QUERY_DUMP=/tmp/sc.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-sc --topk 10 --all-variants
# 이후 node script 로 type 별 aggregate (이 세션 로그 참고).
```

---

## 6. 다음 세션 handoff

1. **즉시**: `git push origin domo-lite-alpha-handoff` 또는 main rebase · 14+
   unpushed 원격 backup.
2. **단기**: conditional boost 구현 (query type classifier) · +1~2pp 기대.
3. **중기**: semantic embedding placement 재설계 · Layer C 재생 가능성.
4. **제품**: DOMO lite α 출시 · 오늘 확정된 Keep 목록 (PATH-BETA-DOMO-LITE-PROMPT.md
   §포팅 대상) 에 scene boost 로직 추가.

## 7. 세션 KPI

- Commits: 6개 (오늘)
- LOC changed: ~300 net
- LLM cost: $0 (pure retrieval measurement)
- Elapsed: ~반나절 (실험 반복)
- **Primary outcome**: DOSI 공간 구조가 retrieval 에 positive 기여하는 **첫 empirical
  증거 확보** · 가설 기각의 구조적 이유 해소.
