# (다) Pilot 실행 가이드

> 생성: 2026-04-18. α-only pilot. Haiku 4.5 generator + Sonnet 4.6 judge.

---

## 사전 준비

```bash
cd ~/Desktop/agent-os/mcp-server
npm install                 # 이미 했으면 스킵
npm run build               # tsc 통과 확인

# API 키 설정 (세션 한정)
export ANTHROPIC_API_KEY=sk-ant-...

# 파이프 smoke (API 호출 없이 mock으로 10Q만 — 설치 확인용, 0.3초)
npx tsx benchmark/ablation/run-qa-ablation.ts --mock
```

mock 실행이 "💾 결과 저장" 까지 나오면 설치 OK.

---

## Pilot — 60Q × α × 4변종

```bash
export ANTHROPIC_API_KEY=sk-ant-...
npx tsx benchmark/ablation/run-qa-ablation.ts --sample --verbose
```

### 기대 수치

```
 규모 : 60Q × 1 retriever × 4 variants = 240 generation + ~180 judge (Layer 2 발동분)
 시간 : 5~15분 (generator latency + Mac 엔진 인제스트)
 비용 : $1~3 USD
        (Haiku 4.5 : $1/1M in, $5/1M out · Sonnet 4.6 : $3/1M in, $15/1M out)
```

### 결과 파일

```
 benchmark/results/ablation/
   ablation-<ts>.json   (trial 전체 + 집계)
   ablation-<ts>.md     (리포트 — 이거 먼저 보면 돼)
```

---

## 결과 판정 체크리스트

Pilot 통과 여부를 결정하는 3조건:

### (a) Δ 신호 — 가장 중요

```
 P2β − P0 Graded Mean Δ 가 양(+) 이어야 함.
 최소 기대:  +0.10 (3점 만점 기준, ≈ 3.3%p 개선)
 이상적:    +0.30~+0.50

 만약 Δ ≤ 0 이면:
  - α retrieval이 충분히 많은 shard를 당기지 못함 → topK 올리기
  - Haiku가 scene 구조를 못 쓸 정도로 약함 → Sonnet 4.6 generator로 실험
  - Scene prompt 자체에 버그 — 샘플 trial JSON에서 generatedText 확인
```

### (b) 판정 안정성

```
 - Layer 1 vs Layer 2 분포 : Layer 2가 40~70% 정도 발동되어야 정상
   · Layer 2 95%+ : containment가 거의 작동 안 함 → 정답 형태 조사
   · Layer 2 5% 미만  : containment가 너무 관대 → normalize 재검토

 - Judge reason 표본 몇 개 읽어보기
   · 특히 hallucination=true 케이스가 의외로 많으면 주의
```

### (c) 비용·시간 실측

```
 Full 500Q 투사:
  pilot_cost × (500 / 60) ≈ 예상 full 비용
  pilot_time × (500 / 60) ≈ 예상 full 시간
 
 내 선험 추정 $20~40 / 4~8h 와 실측이 크게 벗어나면 Full 매트릭스 조정.
```

---

## 옵션들

```
 --sample        60Q (longmemeval_oracle_50.json)   — Pilot 기본
 --medium        205Q                                — 중간 규모
 --full          500Q                                — Full 벤치
 --mock          API 없이 smoke
 --topk N        retrieval top-k (기본 5)
 --max-tokens N  Memory Context 상한 (기본 4000)
 --gen-model X   다른 generator 모델로 실험
 --judge-model X 다른 judge 모델
```

---

## Pilot 통과 후

3조건 통과하면 `#15 결과 리뷰` 태스크에서 함께 확인 후 Full 500Q 진입.
실패하면 원인 분석 — 샘플 trial들의 generatedText·verdict reason을 같이 읽자.

---

## 부차 주의

- 인제스트 중 bulk mode 활성화 (`engine.setBulkMode`) — scheduleRebuild 억제. Phase 1이 예전 bench보다 훨씬 빠를 것. 만약 Phase 1이 10분+ 걸리면 bulk mode가 적용 안 된 상태 의심 — 최신 build 확인.
- Phase 2 trial 루프는 generator latency 지배 (Haiku 호출당 ~1-3s × 240회).
- β retriever(ChromaDB)는 미구현 (task #11, #18). α-only Pilot 이후 결정.
