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

## 검증 카테고리 — 핵심 7가지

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

## 검증 체크리스트

- [ ] §1 schema 일관성 — 단수 districtId 가정 코드 모두 발견 + 평가
- [ ] §2 citation 에 multi-membership 정보 노출 확인 (또는 해당 없음 명시)
- [ ] §3 persistence — graph.json 에 districtIds 보존 + 재load 동작
- [ ] §4 MOIM 계약 — district 노출 정책 결정 + 필요 시 계약 업데이트
- [ ] §5 backward compat — 어제 persist 로 오늘 코드 실행 OK
- [ ] §6 진단 도구 — diag-*.ts 호환성 점검
- [ ] §7 test suite — 단위 테스트 모두 통과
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
