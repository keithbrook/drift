# 논문 수정 요청 — 누적

> 첫 논문 초안 작성 후 발견된 수정 사항을 모아뒀다가 한 번에 요청.
> 새 논문 세션에 이 파일 내용을 붙여 "아래 항목을 반영해 수정해줘" 라고 전달.

---

## R1. Node label 역할 명확화 (2026-04-18)

### 맥락
"Phase 1 cleanup 에서 `extractNodeLabel` 로 node label 을 key-phrase 추출로 개선" 이라고 기재될 때, 이게 "node 를 retrieval content 로 쓰는 것" 처럼 읽히면 "Node = 인프라, 추론에 직접 쓰지 않는다" 는 DOSI 의 핵심 원칙과 충돌.

### 실제 내용 (코드 검증됨)
현재 DOSI 에서 **node label 은 retrieval content 가 아님**. 실제 역할 세 가지:

1. **Cross-shard 엣지 형성 (공간 인프라)** — label 단어 겹침이 shard 간 엣지 생성 기준 → LPA street 발견의 원료
2. **memberNodeLabels (주소체계의 자연어 표현)** — street 대표 노드 라벨을 scene prompt 에서 `"주요 노드 [X·Y·Z] 근처"` 로 LLM 에게 공간 맥락 전달
3. **findOrCreateScene BM25 매칭** — 새 shard 가 어느 scene 에 붙을지 판정

주 retrieval 경로 (`resolveContext` → `searchShardsOnly`) 는 `shardBm25` (shard content 인덱스) 만 사용. `this.bm25` (node 인덱스) 는:
- `resolveContextLegacy` (v1 레거시, 현재 미사용)
- `findOrCreateScene` (scene 매칭)
- `queryGraph` (관리자 탐색 tool)
에서만 호출됨.

### 논문 반영 요청
- **Architecture 절**: "node = 공간 인프라" 원칙 설명에 한 줄 추가:
  > *"node label 은 (a) 공간 엣지 형성 및 (b) scene prompt 의 spatial context 표현 용도로만 쓰이며, 직접 retrieval content 로 검색되지 않는다."*

- **Phase 1 cleanup 기록 절** (있다면): `extractNodeLabel` 개선을
  > *"retrieval 성능 직접 향상" 이 아니라 "공간체계가 LLM 에 표현하는 자연어 어휘의 정제"* 로 서술.
  - MemPalace/Mem0 등과의 차별점 강조: DOSI 는 내부 주소 해시는 숨기되 (R-I9/10), 그 해시가 가리키는 공간 맥락의 **자연어 표현만** 노출한다.

- **Discussion 절**: 블록체인 비유 한 문장
  > *"streetId 해시는 여전히 내부용 (R-I9/R-I10). 노출되는 것은 그 해시가 가리키는 공간 맥락의 '의미 요약' 인 member node labels 뿐이다."*

---

## 신규 수정 항목 추가 규칙

새 발견 생길 때마다 아래 템플릿으로 섹션 추가:

```markdown
## R<N>. <한 줄 제목> (<날짜>)

### 맥락
<왜 수정이 필요한가>

### 실제 내용
<정확히 어떻게 다른가, 근거·코드 라인>

### 논문 반영 요청
- **<섹션명>**: <어떻게 고칠지>
```
