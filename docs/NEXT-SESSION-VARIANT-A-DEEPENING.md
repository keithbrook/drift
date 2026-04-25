# Next Session · 변종 A (entity district) 심화

## 컨텍스트 (이전 세션 결과)

`docs/SESSION-2026-04-25-domain-district.md` 참조. 핵심:

- **변종 A (entity district) 가 새 peak 74.9% 달성** (어제 67.5% peak 대비 +7.4pp)
- entity ~500 카테고리 (DOMAIN_KEYWORDS flat) · cross-domain entity ratio 89% · avg memberships/shard 19.76
- slot (변종 B) 은 72.4% 로 product 와 동등 — slot 5 카테고리는 너무 거시적
- §4.0b 가설 (domain × scene 교집합) 도 embedding domain 위에서 완전 실증 (single-session-user −1.4pp 회귀 → +2.9pp 회복)

코드 상태 (commit `domo-lite-alpha-handoff` branch 의 마지막 commit 기준):
- `DOSI_DOMAIN_INFERENCE=embedding` · `DOSI_DISTRICT_MODE=entity` · `DOSI_BOOST_MODE=district` 가 peak config
- `engine.ts` `_admitEntityDistricts` (ingest) + boostMode='district' (retrieval) 구현 완료
- multi-membership rebuildSpatial 버그 fix 완료

## 목표

entity district 의 ceiling 탐색 — peak 74.9% 가 한계인지, 추가 +1~3pp 여지가 있는지.

## 실험 후보 (우선순위 순)

### 1. Mult sweep (가장 작음 · 30분)

현재 `DOSI_ADDRESS_BOOST_MULT=1.1` 고정. entity district 의 sweet spot 미확인.

```bash
for MULT in 1.05 1.08 1.10 1.12 1.15 1.20; do
  rm -rf /tmp/p-ent-m${MULT}
  rm -f /tmp/ent-m${MULT}.jsonl
  DOSI_DOMAIN_INFERENCE=embedding DOSI_DISTRICT_MODE=entity \
  DOSI_ADDRESS_BOOST_MULT=${MULT} DOSI_BOOST_MODE=district \
  DOSI_PER_QUERY_DUMP=/tmp/ent-m${MULT}.jsonl \
    npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
      --persist /tmp/p-ent-m${MULT} --topk 10 --all-variants 2>&1 \
      | grep -E "ingest 완료|baseline|street|recall" | head -10
done
```

기대: 1.10 가 peak 일 가능성 (어제 scene mult sweep curve 와 비슷 패턴 예상). 1.15+ 는 noise 유입.

### 2. NER-expanded vocab (§4.0d 옵션 2 · 2-3 시간)

현재 entity vocab = DOMAIN_KEYWORDS flat (~500). 한정된 일반명사. **NER (named entity recognition)** 으로 확장:

- 고유명사 (Gangnam, Tokyo, Anthropic, ...) — 현재 0개 covered
- 시간 표현 (yesterday, last week, 2024-spring, ...) — 현재 일부 (DOMAIN_KEYWORDS time slot)
- 인물 이름 (mom, John, my manager, ...) — 일부

**구현 옵션:**

A) **JS-side regex/heuristic NER** (가벼움 · 종속성 없음)
- 대문자 시작 단어 sequence → 고유명사 후보
- 날짜 패턴 (`/\d{4}-\d{2}-\d{2}/`, `/(yesterday|tomorrow|last \w+)/i`)
- 인물 패턴 (`/my (mom|dad|manager|partner|...)/i`)
- false positive 많을 수 있지만 entity vocab 확장 효과 측정 가능

B) **`compromise.js` 또는 `wink-nlp`** (npm 종속성 · 더 정확)
- compromise.js: ~600KB · 영어만 · 간단 NER
- wink-nlp: ~2MB · multilingual · 더 정확

C) **LLM 기반 NER 1회 인덱싱** (~$2 for 10k corpus)
- ingest 시 한 번만 NER call (캐시) · retrieval 영향 0
- 정확도 highest

**권장**: A 부터 시작 (의존성 0). 효과 측정 후 B/C 검토.

### 3. Entity + Product 조합 (§4.0c 옵션 4 · 1 시간)

현재 `BOOST_MODE` 는 단일 신호 (entity 또는 product 하나). 두 신호 동시 boost:

```ts
// engine.ts boost 분기 추가
if (boostMode === 'entity-product') {
  // entity district overlap × product (D×S) 교집합
  const entityF = computeEntityFactor(...);
  const productF = computeProductFactor(...);
  addrFactor = entityF * productF;  // 또는 max, 또는 가중합
}
```

기대: entity (entity-level 횡단) + product (domain-scene 교집합) 가 보완적 신호 → 누적 효과.
실측 +0.5~1.5pp 가능성. 단 두 axis 모두 강하게 매치 요구하면 false negative 위험.

### 4. Anchor variant 의 +11.7pp 분석

오늘 결과에서 entity 가 anchor variant 에서 압도적 (+11.7pp vs product). 원인 분석:

- anchor 는 query 의 핵심 노드만 매칭하는 retrieval pathway
- entity multi-membership (avg 19.76) 으로 anchor 매칭이 더 많은 shard 활성화
- **anchor variant 가 production 시나리오 (LLM 이 좁은 candidate set 에서 선택) 와 더 유사할 수 있음**

→ anchor variant 의 metric 가 production 효용 proxy 로 더 적합한지 별도 검증.

### 5. Domain registry consolidate 영향

`DomainRegistry` 가 20 shards 마다 자동 consolidate (merge 비슷한 centroids). 현재 default
mergeThreshold=0.75. entity district 와 함께 작동할 때:
- domain 이 줄어들면 (merge 효과) entity 의 cross-domain ratio 어떻게 변하나?
- consolidateInterval 을 100 으로 올려서 (덜 자주 merge) 비교

## 리스크 / 예상 함정

1. **NER false positive** — 정밀도 낮으면 entity vocab 의 noise 증가 → 오히려 retrieval 하락 가능
2. **vocab explosion** — NER 확장 시 entity district 가 1000+ 늘어나면 단일 entity 당 shard 가 적어져 추적 효과 감소
3. **mult interaction** — entity 의 sweet spot mult 가 product 의 1.1 과 다를 수 있음

## 측정 기준

- baseline r@5 ≥ 75% 면 의미 있는 진전 (현 74.9% 위)
- single-session-user / multi-session 둘 다 손실 없이 상승해야 정상
- ingest 시간 < 30분 유지 (NER 추가로 +5~10분 허용)

## 출발 체크리스트

```bash
cd ~/Desktop/agent-os/mcp-server
git status   # 깨끗한지
git log --oneline -5  # 어제 commit 정리됐는지

# 환경
unset NODE_OPTIONS NODE_EXTRA_CA_CERTS
export DOSI_DOMAIN_INFERENCE=embedding
export DOSI_DISTRICT_MODE=entity

# 현 peak 재현 (74.9% 기대)
DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=district \
DOSI_PER_QUERY_DUMP=/tmp/baseline-replay.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-replay --topk 10 --all-variants

# 위 결과 baseline r@5 가 74.9% 근처면 출발 OK. 아니면 환경 점검.
```

## Stretch goals

- entity district 시각화 (어떤 entity 가 어떤 domain 군집에 모이는지)
- Entity 자동 naming (현재 entity-key 가 raw keyword) — top-N keyword digest 등으로 자연어 이름

## 절대 손대지 말 것

- `rebuildSpatial` 의 districtIds 보존 로직 (오늘 fix 한 5 LOC) — 잘못 건드리면 multi-membership 1.00 으로 회귀
- `domainRegistry.assign` cosine threshold 0.78 default — bge-large embedding 튜닝값
- `boostMode='product'` 분기 — §4.0b 의 fundamental 결과
