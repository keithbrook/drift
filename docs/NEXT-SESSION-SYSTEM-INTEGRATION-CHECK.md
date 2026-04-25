# Next Session · System Integration 검증

## 컨텍스트 (이전 세션 결과)

`docs/SESSION-2026-04-25-domain-district.md` 참조. 핵심:
- **embedding domain** (`DomainRegistry.assign` no-LLM) + **entity district** (multi-membership) 구조 도입
- baseline r@5 65.9% → 74.9% (+9.0pp · Bar 70% +4.9pp 여유)
- ~640 LOC 변경 (chunker · domain-registry · types · engine · test-retrieval-scale)

## 목표

**오늘 변경된 domain + district 구조가 DOSI engine 시스템 전체에 일관되게 반영됐는지 검증**.

retrieval 벤치는 통과했지만 시스템 외부와의 인터페이스 (citation · prompt · MOIM 계약 ·
persistence · MCP server 등) 가 새 schema 와 일치하는지 확인 안 됐음. retrieval 만 작동하고
다른 곳에서 schema mismatch / NaN propagation / 단수↔복수 혼동 가능성 있음.

## ⚠️ 본질적 우려 — "기획·설계는 있는데 코드 path 가 그걸 안 호출" 패턴

DOSI 개발사에서 반복적으로 발생한 disconnect:

| 사건 | 디자인 의도 | 실제 동작 | 늦게 발견된 시점 |
|---|---|---|---|
| §4.0d (어제) | DistrictRegistry · shardToDistrictUnit · address.districtId 모두 갖춘 entity 시스템 | retrieval boost 의 'entity' 모드가 extractEntityKeywords 직접 호출 (DistrictRegistry 무관 — 평행 시스템) | 어제 측정 후 |
| domain shortcut (오늘) | embedding cluster (cosine threshold + spawn) docstring 명시 | `DOSI_DOMAIN_INFERENCE=keyword` 모드가 DomainRegistry 자체를 우회 | 오늘 §1.3 |
| multi-membership squash (오늘) | districtIds[] 복수 schema | rebuildSpatial 이 단수로 squash → 평균 1.00 무력화 | 오늘 §1.7 |

**공통 패턴**:
1. 모듈 X 가 풍부하게 구현됨 (수백 LOC, docstring 도 명시)
2. 그러나 default 또는 측정용 path 가 X 를 우회
3. 테스트는 통과 (다른 path 로) → **X 가 정말 작동하는지 검증 안 됨**
4. 한참 후 measurement anomaly 추적 중 발견 → 시간 낭비

이 검증 세션의 **본질적 목적** = 위 패턴이 오늘 commit (~640 LOC) 에 또 숨어있는지 색출.
schema mismatch 같은 micro-issue 보다 **훨씬 우선**.

## 검증 카테고리 — 11가지 (micro 7 + macro 4)

### 1. Schema 일관성

types.ts 에 `SpatialAddress.districtIds[]` (복수) 와 `DistrictUnit.kind/entityKey/domainTags/slot`
추가됨. 이 새 필드들을 사용하는 모든 코드가 정상 동작하는지.

**점검 명령**:
```bash
# 단수 districtId 만 가정한 코드 위치 (잠재 단점)
grep -rn "address.districtId\b" src/ | grep -v ".districtIds"
grep -rn "node.address.districtId\b" src/ | grep -v ".districtIds"

# DistrictUnit 의 새 필드 사용처
grep -rn "\.kind\b\|\.entityKey\b\|\.domainTags\b\|\.slot\b" src/
```

**검토 필요 파일** (district 정보 사용):
- `src/prompt-renderer.ts` — citation rendering 시 districtId 노출 방식
- `src/address.ts` — 주소 출력 함수 (`{domain}시 · {districtId}구`)
- `src/index.ts` — MCP server 의 외부 계약
- `src/test-citation-smoke.ts`, `src/test-real-llm-smoke.ts` 등 — 기존 테스트 전제
- `src/diag-citation-group-street.ts`, `src/diag-street-scene-coverage.ts` 등 — 진단 스크립트

각 파일이 단수 districtId 만 가정하면 entity/slot 모드에서 첫 번째만 사용 (정보 손실) 될 수 있음.

### 2. Citation rendering

citation 은 LLM 에 노출되는 출처 메타데이터. district 정보가 어떻게 렌더링되나?

**점검**:
```bash
grep -rn "districtId\|districtUnit\|district" src/prompt-renderer.ts
```

확인할 것:
- citation 에 단일 district 만 노출되면 entity 모드의 multi-membership 정보 손실
- entity district id 가 `entity-N` 형식인데 사람이 읽기 어려움 → entityKey 노출 검토
- domainTags (cross-domain) 가 citation 에 표시되어야 의미 있을지

**스모크 테스트**:
```bash
DOSI_DOMAIN_INFERENCE=embedding DOSI_DISTRICT_MODE=entity \
  npx tsx src/test-citation-smoke.ts 2>&1 | head -50
```

citation 출력에 `entity-1`, `entity-42` 같은 익명 id 가 노출되면 entityKey 로 치환 필요.

### 3. Persistence (재ingest 안 하고 재시작 시)

`JsonStore` 가 graph 를 disk 에 저장 (graph.json, shards.json 등). 새 schema 필드 (`districtIds[]`,
`kind`, `entityKey`) 가 직렬화 / 역직렬화 round-trip 견디는지.

**점검**:
```bash
# 1) ingest 후 store 파일 검사
DOSI_DOMAIN_INFERENCE=embedding DOSI_DISTRICT_MODE=entity \
  npx tsx src/test-retrieval-scale.ts --scale 1k --mode keyword \
    --persist /tmp/p-persist-test --topk 10 --all-variants

ls /tmp/p-persist-test/
cat /tmp/p-persist-test/graph.json | jq '.nodes[0].address' | head
# districtIds 필드 있는지 확인
```

```bash
# 2) 재시작 후 동일 persist dir 로 retrieval 만 (새 ingest 없음)
DOSI_DOMAIN_INFERENCE=embedding DOSI_DISTRICT_MODE=entity \
DOSI_BOOST_MODE=district DOSI_ADDRESS_BOOST_MULT=1.1 \
  npx tsx src/test-retrieval-scale.ts --scale 1k --mode keyword \
    --persist /tmp/p-persist-test --topk 10 --all-variants  # SAME persist
# (ingest skip 또는 incremental — 결과가 첫 측정과 같아야)
```

만약 `DistrictUnit` 자체가 persist 안 되면 (현재 districtUnits Map 의 직접 serialize 없음)
재시작 후 districtMode='entity' 모드의 district 들 모두 사라짐. 이건 **현재 known limitation** —
session 별 in-memory only. fix 필요할 수도.

### 4. MOIM 계약 호환

MOIM (DOMO 통합 시 사용되는 MCP 인터페이스) 의 외부 계약 v0.1.8-α 에 `sceneMembers[]` 등이
정의됨. district 정보가 MOIM 에 노출되는지, 노출된다면 schema 일관성 검토.

**점검 파일**:
- `src/index.ts` — MCP tool definitions
- `docs/PATH-BETA-DOMO-LITE-PROMPT.md` 의 §포팅 대상
- `moim/src/...` (별도 repo 일 수도)

**확인 항목**:
- MCP 의 `resolve_context` tool 이 반환하는 객체에 district 정보가 있는가
- districtId 단수만 노출되는가, districtIds 복수도 노출되는가
- 계약 v0.1.8 → v0.1.9 (district multi-membership 반영) 업그레이드 필요한가

### 5. Backward compat (기존 persist 데이터)

오늘 commit 전의 데이터로 ingest 한 persist dir 들이 (예: `/tmp/p-emb-product-0425`) 새 코드로
load 되는지.

**점검**:
```bash
# 어제 commit 으로 만들어진 persist (districtIds 없는 데이터)
DOSI_DOMAIN_INFERENCE=embedding \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-emb-product-0425 --topk 10 --all-variants
# 에러 없이 실행되어야. district 정보 없으면 districtMode='off' 처럼 동작.
```

types.ts 의 `districtIds?: string[]` 가 optional 이므로 backward compat 자동 보장. 하지만
`shardToDistrictUnits` 재구축 시 기존 districtId (단수) → districtIds (복수) 로 fallback 처리되는지
확인.

### 6. 진단 / debug 도구

`scripts/diag-domain-registry.ts` 가 placeholder 상태. DomainRegistry persistence 추가 후 활성화 필요.

`scripts/compare-product-vs-scene.py` 는 작동 확인됨.

기타 `src/diag-*.ts` 파일들이 district 새 schema 와 호환되는지 점검:
```bash
# 최근 사용된 진단들 — 기존 단수 districtId 가정한 코드일 가능성
ls src/diag-*.ts
# 각각 npx tsx 로 실행해서 에러 나는지 확인
```

### 7. Test suite

기존 단위 테스트가 새 schema 와 호환되는지:

```bash
ls src/test-*.ts
# 각 테스트 실행
for t in src/test-*.ts; do
  echo "=== $t ==="
  npx tsx "$t" 2>&1 | tail -5
done
```

특히 critical:
- `test-engine.ts` — engine 핵심 동작
- `test-citation-smoke.ts` — citation 렌더링
- `test-real-data.ts` — 실제 데이터 round-trip
- `test-address-context-roundtrip.ts` — 주소 직렬화

---

## 🎯 Macro 카테고리 — disconnect 패턴 색출

위 §1~7 은 micro-issue (schema · citation · persistence). 아래 §8~11 이 **본질적 우려 → "기획 vs
구현 disconnect" 색출의 핵심 도구**.

### 8. Vision-to-code traceability matrix

DOSI 의 모든 design docs 의 비전 항목을 enumerate 하고 각 항목이 코드에서 어떤 모듈 / 함수 /
필드로 구현됐는지 추적.

**대상 docs** (모두 `docs/` 또는 root):
- `CLAUDE.md` (user 의 글로벌 작업 원칙)
- `PATH-BETA-DOMO-LITE-PROMPT.md` (DOMO lite α 비전 + 포팅 대상)
- `docs/SCENE-NAMING.md` (네이밍 규약)
- `docs/SESSION-2026-04-18*.md` ~ `SESSION-2026-04-25*.md` (모든 세션 노트의 비전 항목)
- `docs/E-DIAGNOSIS-LAYER-BC.md`
- `src/domain-registry.ts` 등 핵심 파일의 file-level docstring (의도된 design)
- 기타 `docs/*.md`

**작업 절차**:
1. 위 docs 의 모든 "디자인 결정" 항목 list-up (예: "domain 은 동적 생성", "scene = cross-domain emergent",
   "district = entity multi-domain tag", "MOIM v0.1.8 contract 의 sceneMembers[]", "halo Top-K clip", ...)
2. 각 항목에 대해 코드 reference 찾기:
   - 어느 파일의 어느 함수/필드/env var 로 구현됐는지
   - 호출 path 가 default 또는 measurement path 에서 활성화되는지
   - **호출되지 않으면 → dead spec / dormant module 표시**
3. 결과를 `docs/SYSTEM-INTEGRATION-AUDIT-2026-04-26.md` 의 매트릭스 표로 정리

**예상 표 형식**:
```
| Vision (출처) | 구현 위치 | Active in default? | Active in test? | 상태 |
|---|---|---|---|---|
| "scene = cross-domain emergent" (§4.0b) | engine.ts buildSceneNetwork | ✅ | ✅ | OK |
| "domain 동적 spawn" (domain-registry docstring) | DomainRegistry.assign | ❌ default keyword 모드 우회 | ✅ embedding 모드만 | ⚠️ default 비활성 |
| "district = entity multi-membership" (§4.0c) | _admitEntityDistricts | ❌ DOSI_DISTRICT_MODE=entity 만 | ✅ | ⚠️ |
| "MOIM v0.1.8 sceneMembers[]" (§14) | (찾기) | ? | ? | TBD |
```

**Disconnect 의심 위치 우선 점검**:
- `extractEntityKeywords` — 어제 §4.0d 의 shortcut. 지금도 boostMode='entity' 에서 호출됨. DistrictRegistry
  와 무관한 평행 시스템. deprecated 표시 또는 제거 결정.
- LLM mode (`DOSI_DOMAIN_INFERENCE=llm/hybrid`) 가 embedding mode 이후에도 작동하는지. 둘이 평행 path.
- `DistrictUnit.character` (LLM 형식) vs entity 모드의 `character: 'entity:keyword'` 형식 — citation
  rendering 일관성.

### 9. Activation matrix (env 조합 × feature)

DOSI 는 여러 env vars 의 조합으로 동작 결정. 각 조합이 실제로 어떤 path 를 활성화하는지 명시 안 됨.

**핵심 env vars**:
- `DOSI_DOMAIN_INFERENCE` ∈ {keyword, embedding, llm, hybrid}
- `DOSI_DISTRICT_MODE` ∈ {off, similarity, urban_plan, entity, slot}
- `DOSI_BOOST_MODE` ∈ {domain, scene, placement, entity, both, all, product, product-soft, district}
- `DOSI_ADDRESS_BOOST_MULT` (1.0 → boost off · >1.0 → boost on)
- `DOSI_RERANK_*` (각 axis on/off)
- `DOSI_SCENE_PROPAGATION` ∈ {off, 1hop, 2hop}

**작업**:
1. 모든 가능한 조합 enumerate (현실적으로는 의미 있는 ~15-20 조합)
2. 각 조합에서:
   - Ingest path 어떤 함수 chain 호출되나?
   - Retrieval path 어떤 함수 chain 호출되나?
   - 어떤 모듈이 idle 인가?
3. **"이 조합에서는 X 가 활성화된다고 의도했는데 실제로는 우회됨"** 케이스 색출

**도구**:
- DOSI_DEBUG=1 환경에서 한 query 돌리면 [dosi-debug] 로그 출력. 이걸 조합 별로 비교.
- 정적 분석: env var 별로 grep `process.env.DOSI_*` 위치 list-up

**예상 산출물**:
```
| DOMAIN | DISTRICT | BOOST | Ingest active modules | Retrieve active boost | 의도 vs 실제 |
|---|---|---|---|---|---|
| keyword | off | domain | chunkSync.inferDomain | inferDomainDistribution | OK |
| embedding | entity | district | chunkSync + assign + entity-districts | findNearest + queryDistrictIds overlap | OK |
| keyword | entity | district | ❌ entity register? | extractEntityKeywords (shortcut) | DISCONNECT |
| ... | ... | ... | ... | ... | ... |
```

### 10. Dormant module / dead reference detection

정의됐지만 실제로 호출되지 않는 코드 색출. 평행 시스템의 흔적.

**점검 명령**:
```bash
# A) export 된 함수 중 import 0 회
for sym in $(grep -rE "^export (function|const|class) [A-Z]" src/ | sed -E 's/.*export (function|const|class) ([a-zA-Z_]+).*/\2/'); do
  count=$(grep -rE "(import \{[^}]*\b${sym}\b|\b${sym}\(|\.${sym}\b)" src/ | grep -v "$(grep -rl "^export.*${sym}" src/)" | wc -l)
  echo "$sym: $count callers"
done | sort -k2 -n | head -20

# B) DOSI_* env var 중 read 0 회
grep -hoE "DOSI_[A-Z_]+" src/*.ts docs/*.md | sort -u > /tmp/all-env-vars.txt
for v in $(cat /tmp/all-env-vars.txt); do
  count=$(grep -rE "process\.env\.${v}\b" src/ | wc -l)
  echo "$v: $count reads"
done | grep " 0 reads"

# C) types.ts 의 새 필드 중 read 0 회
for field in districtIds kind entityKey domainTags slot; do
  reads=$(grep -rE "\.${field}\b" src/ | grep -v "types.ts" | wc -l)
  echo "$field: $reads usages"
done

# D) 함수 정의 직후 caller 없는지
grep -rE "^export function|^  (private|public|protected) [a-zA-Z_]+\(" src/ | head -50
```

**예상 발견**:
- 어제 §4.0d 의 `extractEntityKeywords` shortcut — 의도적 deprecated? 또는 실수로 남은 dead code?
- `DOSI_RERANK_CITY_W` 같은 env var — 정의는 있지만 default 0.2 로 별 영향 없음. read 회수 점검.
- `DistrictUnit.semanticCentroid` — 정의됐지만 실제 사용처 있는지

### 11. End-to-end signal flow trace

한 실제 query 가 들어왔을 때 어떤 signal 들이 어떻게 합산되는지 step-by-step 추적.

**작업**:
1. Sample query 5 개 선택 (multi-session / single-session / temporal · 다양한 type)
2. 각 query 에 대해 `DOSI_DEBUG=1` 으로 retrieval 실행
3. log 에서 다음 정보 추출:
   - BM25 + embedding 의 hybrid seed score (어디서 나왔나)
   - 5 axis rerank bonus (coherence / city / ancestry / recency / scene) 각각의 기여
   - addr boost (domain / scene / district 어떤 게 적용됐나, mult 얼마)
   - 최종 score 계산 식 (의도와 일치하는가)
4. **의도된 모든 boost / filter 가 실제로 적용됐는지 검증**

**산출물**:
```
Query: "What time do I stop checking work emails?"
  Type: temporal-reasoning
  Seed top-5 (BM25+emb): [shard-A: 0.85, shard-B: 0.72, ...]
  Rerank:
    coherence: +0.12 (street density 3, weight 0.5)
    city: +0.04 (domain match, weight 0.2)
    ancestry: 0
    recency: +0.01 (5일 전, weight 0.10)
    scene: +0.08 (sceneId-7 hit count 3)
  Addr boost:
    boostMode=district, queryDistrictIds={ent-15, ent-203}
    shard-A districts={ent-15, ent-89}, overlap 1/2 = 0.5
    addrFactor = 0.5 → addrMult = 1.05
  Final: 0.85 * 1.21 * 1.05 = 1.080  (top 1)
  Expected: shard-A ✅
```

이 trace 가 의도된 path 와 일치하면 system integration OK. 안 맞으면 어디서 drop 됐는지 찾기.

---

## 검증 체크리스트

**Micro (§1~7)**:
- [ ] §1 schema 일관성 — 단수 districtId 가정 코드 모두 발견 + 평가
- [ ] §2 citation 에 multi-membership 정보 노출 확인 (또는 해당 없음 명시)
- [ ] §3 persistence — graph.json 에 districtIds 보존 + 재load 동작
- [ ] §4 MOIM 계약 — district 노출 정책 결정 + 필요 시 계약 업데이트
- [ ] §5 backward compat — 어제 persist 로 오늘 코드 실행 OK
- [ ] §6 진단 도구 — diag-*.ts 호환성 점검
- [ ] §7 test suite — 단위 테스트 모두 통과

**Macro (§8~11) — disconnect 색출의 핵심**:
- [ ] §8 Vision-to-code matrix — 모든 design docs 의 비전 항목 vs 코드 mapping. **disconnect 케이스 모두 list-up**
- [ ] §9 Activation matrix — env 조합 별 활성화 path. **의도 vs 실제 불일치 케이스 색출**
- [ ] §10 Dormant module — 정의됐지만 caller 0 인 코드. dead 또는 deprecated 분류
- [ ] §11 E2E signal flow — sample query 5 개 trace. 의도된 모든 boost 적용됐는지 검증

- [ ] 결과 정리 → `docs/SYSTEM-INTEGRATION-AUDIT-2026-04-26.md` 작성

## 발견 시 처리 원칙

1. **Critical (시스템 오류)** — 즉시 fix · 새 commit
2. **High (정보 손실 / 일관성 깨짐)** — fix 또는 명시적 도큐 + commit
3. **Medium (개선 가능)** — issue 로 등록 · 다음 세션 후보
4. **Low (cosmetic)** — 무시 또는 batch fix

## 출발 체크리스트

```bash
cd ~/Desktop/agent-os/mcp-server
git log --oneline -10
git status

# 컴파일 점검
npx tsc --noEmit 2>&1 | grep -v "diag-louvain-scene"  # graphology 기존 에러 제외

# 테스트 환경
unset NODE_OPTIONS NODE_EXTRA_CA_CERTS
```

## 절대 손대지 말 것

- 오늘 추가된 entity / slot district 의 ingest 로직 (peak 의 기반)
- `rebuildSpatial` districtIds 보존 (multi-membership 핵심)
- `DomainRegistry.assign` cosine threshold (튜닝값)

## 측정 결과 보고 형식

각 검증 카테고리 마다:
```
### §N. [카테고리명]

- 상태: ✅ pass / ⚠️ partial / ❌ fail
- 발견사항: [구체적 문제]
- 영향: [retrieval / citation / MOIM / 기타]
- 처리: [fix 됨 / issue 등록 / 무시]
```

마무리에 누적 통과율 + risk 평가.
