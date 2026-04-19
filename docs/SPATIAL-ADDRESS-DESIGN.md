# DOSI 엔진 — 공간 주소체계 이식 설계

## 현황: 원본 서비스 vs 현재 엔진

### 원본 (브라우저 서비스)
```
텍스트 → AI가 의미 분석 → 좌표 배치 (R1~R18 규칙)
       → 주소 자동 산출 (시·구·동·번지)
       → LPA 기반 스트리트 발견 (유기적 커뮤니티)
       → 감쇠 모델로 맥락 전파 (같은 길 0.85, 다른 길 1-hop 0.35...)
       → scene prompt (centroid + domain_mix + gap_nodes + boundary)
```

### 현재 DOSI 엔진 (MCP)
```
텍스트 → 노드 1개 생성 (도메인 centroid 근처 랜덤 좌표)
       → BM25 + embedding 검색
       → 유클리드 거리 기반 단순 확산 (반경 0.15)
       → scene prompt (centroid + domain_mix만)
```

**빠진 것**: 텍스트 분해, 주소체계, 스트리트/감쇠 모델, gap_nodes, AI 자율 배치 전부.

---

## 설계 목표

MUNGI OS 서비스의 주소체계(시·구·동·스트리트)를 DOSI 엔진에 적용.
텍스트를 먼지처럼 쪼개 주소에 뿌리고, 주소 기반으로 맥락을 빠르게 해상.

---

## Phase 2-A: 주소체계 + 텍스트 분해

### 2-A.1 주소 계층 (원본 address.ts 기반)

```
시(City)     = 서비스 최상위 공간 (DOSI 단일 서비스면 생략 가능)
구(District) = 도메인 (업무, 건강, 성장, 개인 등)
동(Dong)     = 의미 클러스터 — AI가 발견하는 토픽 그룹
스트리트     = LPA로 발견되는 유기적 경로 (cross-domain 가능)
번지         = 동/스트리트 내 개별 먼지(fragment) 위치
```

MCP 엔진에서는 시(City)를 생략하고 구·동·스트리트·번지 4계층으로 시작.
(OS 서비스 차용 시 시(City) = 서비스 인스턴스로 확장)

### 2-A.2 텍스트 분해 ("먼지")

원본에서는 노드가 이미 개념 단위로 존재했음 (사람/AI가 만든 키워드 노드).
LongMemEval 같은 대화 데이터에서는 텍스트를 의미 단위로 쪼개야 함.

**분해 전략:**

```
입력 텍스트 (대화 세션)
  ↓
1단계: 문장 분리
  ↓
2단계: 의미 단위 청킹 (1~3문장 단위, 의미 전환점에서 분리)
  ↓
3단계: 각 청크에 도메인 태깅 (구 결정)
  ↓
4단계: 청크를 embedding 유사도 기반으로 클러스터링 (동 결정)
  ↓
5단계: 클러스터 내 순서 배정 (번지)
  ↓
6단계: 엣지 생성 (같은 세션 내 인접 청크, 유사도 기준)
  ↓
7단계: LPA로 스트리트 발견 (청크 축적 후 주기적)
```

**청크 = 먼지 = 엔진의 기본 단위.** 현재의 GraphNode에 대응.

### 2-A.3 주소 기반 감쇠 모델 (원본 street.ts 기반)

현재 `spatialSpread`의 유클리드 거리 기반 → 주소 계층 감쇠로 교체.

```typescript
// 주소 기반 감쇠 (원본 streetDecay 이식)
같은 스트리트 + 같은 서브스트리트 → 0.85
같은 스트리트, 다른 서브스트리트   → 0.55
다른 스트리트, 1-hop 엣지         → 0.35
다른 스트리트, 2-hop              → 0.20
미연결                           → 0.10
```

이게 BM25/embedding 검색 결과의 **공간 확산** 단계를 대체.
"자전거"를 찾으면 → 같은 스트리트의 "치앙마이 라이딩", "운동 루틴"이 0.85로 따라옴.

### 2-A.4 좌표 배치

원본의 Hive Ring 에이전트 시스템은 브라우저 전용.
MCP 엔진에서는 **embedding 기반 좌표 산출**:

```
새 청크 생성 시:
  1. 청크 embedding 벡터 계산
  2. 기존 모든 청크와 cosine similarity
  3. 가장 유사한 청크 근처에 배치 (+ 약간의 jitter)
  4. 도메인 → 구(District) 자동 결정
  5. 클러스터 → 동(Dong) 자동 결정 (embedding 클러스터)
  6. 스트리트 → LPA 주기적 재계산
```

좌표는 [0,1] 정규화 공간 유지 (원본과 동일).
차이점: 원본은 AI가 R1~R18 규칙으로 배치 → MCP에서는 embedding 유사도로 자동.

---

## Phase 2-B: AI 자율 배치/검색 (resolve pipeline 개편)

### 2-B.1 저장 파이프라인 (store)

```
store_memory(content, query)
  ↓
1. 텍스트 분해 → 청크 리스트
2. 각 청크에 도메인 추론 → 구(District)
3. 각 청크 embedding → 좌표 배치 + 동(Dong) 결정
4. 인접 청크 엣지 생성
5. GraphNode로 저장 (주소 필드 추가)
6. BM25 + embedding 인덱스 갱신
7. (비동기) LPA 스트리트 재발견
```

### 2-B.2 검색 파이프라인 (resolve)

```
resolve_context(query)
  ↓
1. BM25 + embedding 하이브리드 검색 → 앵커 청크
2. 주소 기반 감쇠 확산 (streetDecay) → 관련 청크 추가
   - 같은 스트리트 자동 포함
   - 같은 동 약하게 포함
3. centroid 계산 (가중 평균)
4. domain_mix 계산
5. gap_nodes 탐색 (선택 bbox 내 미매칭 청크)
6. scene prompt 생성 (원본 형식 복원)
```

### 2-B.3 타입 변경

```typescript
// GraphNode 확장
interface GraphNode {
  id: string;
  label: string;
  domain: string;
  x: number;
  y: number;
  narrative?: string;
  // ── 주소 필드 추가 ──
  address?: {
    district: string;   // 구
    dong: string;       // 동 (클러스터 id)
    bunji: number;      // 번지
  };
  streetId?: string;     // LPA 발견 스트리트
  substreetId?: string;  // 서브스트리트
  // ── 청크 메타 ──
  sourceShardId?: string; // 이 청크가 분해된 원본 shard
  chunkIndex?: number;    // 원본 내 순서
  createdAt: number;
  lastReferencedAt: number;
}
```

---

## Phase 2-C: 임시저장 (추론 캐싱)

Phase 2-A, 2-B 완료 후 진행.

### 개념

500개 세션 처리 시, 질문 1을 풀면서 파악한 맥락 구조를
공간에 임시 저장 → 질문 2에서 중복 탐색 없이 재활용.

```
질문 1: "What marathon am I training for?"
  → 검색 결과 + 맥락 구조를 임시 청크로 공간에 저장
  → 주소: 임시구/추론동/Q1번지

질문 2: "How is my knee injury affecting training?"
  → 검색 시 임시구/추론동의 Q1 청크가 높은 감쇠로 연결
  → marathon + training 맥락을 다시 계산할 필요 없음
```

### 구현 방향

```typescript
// 임시 도메인: "_inference"
// TTL: 세션 종료 시 자동 삭제 또는 명시적 flush
interface TempChunk extends GraphNode {
  domain: '_inference';
  ttl: number;           // ms
  sourceQueryId: string; // 어떤 질문에서 생성됐는지
}
```

---

## 구현 순서

```
Phase 2-A (주소체계 + 텍스트 분해)
  ├─ 2-A.1  주소 타입 정의 (types.ts 확장)
  ├─ 2-A.2  텍스트 청킹 모듈 (chunker.ts 신규)
  ├─ 2-A.3  주소 감쇠 모델 (address.ts 이식 — street.ts 포함)
  ├─ 2-A.4  embedding 기반 좌표 배치 (placement.ts 신규)
  └─ 2-A.5  LPA 스트리트 발견 (street.ts 이식)

Phase 2-B (AI 자율 배치/검색)
  ├─ 2-B.1  store 파이프라인 개편 (engine.ts storeMemory 교체)
  ├─ 2-B.2  resolve 파이프라인 개편 (engine.ts resolveContext 교체)
  └─ 2-B.3  벤치마크 재실행 + 비교

Phase 2-C (임시저장)
  ├─ 2-C.1  임시 도메인 + TTL 메커니즘
  ├─ 2-C.2  추론 캐싱 레이어
  └─ 2-C.3  벤치마크 (연속 질문 시나리오)
```

---

## 핵심 이식 대상 파일

| 원본 파일 | 역할 | DOSI 대응 |
|-----------|------|-----------|
| `src/lib/address.ts` | 시·구·동·번지 주소 산출 + 감쇠 | `src/address.ts` (신규) |
| `src/lib/street.ts` | LPA 스트리트 발견 + 계층 감쇠 | `src/street.ts` (신규) |
| `src/lib/scene.ts` | scene context 계산 | `engine.ts` resolveContext 내부 |
| `src/data/cluster-summaries.ts` | 동(Dong) 클러스터 정의 | 동적 클러스터링으로 대체 |
| (없음) | 텍스트 분해 | `src/chunker.ts` (신규) |
| (없음) | embedding 기반 좌표 배치 | `src/placement.ts` (신규) |
