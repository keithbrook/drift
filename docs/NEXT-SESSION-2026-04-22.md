# 다음 세션 요청 프롬프트 (2026-04-22 이후) — 2nd edition

> 2026-04-21 10k re-validation 세션 완료. 아래는 새 발견에 기반한 업데이트.

---

## 0. 이전 세션 끝 상태 (2026-04-21)

**10k scale 재측정 결과 · 60Q QA:**

| | 1k P2β_v3+**street** (#41) | 10k P2β_v3+**street** | 10k P2β_v3+**scene** |
|---|---|---|---|
| Bin | 51.7% | **41.7%** (−10pp) | **45.0%** |
| Halluc | 16.7% | 18.3% | 15.0% |
| Missing | 20.0% | **36.7%** | 28.3% |

**Street halo 폭증: avg 2.1 → 37.0 (17.6x for 11x data).**  
**Variant divergence = 0 — Layer B/C 완전 사망.**

→ #41 production default (`DOSI_CITATION_GROUP=street`) 는 10k+ 에서 회귀.
Missing 이 특히 악화. 원인은 halo-absorption scale-out.

---

## 1. 권장 다음 작업 (우선순위)

### A. **Street halo Top-K clip** (가장 빠른 fix)

- `materializeStreetScenes` 의 halo 흡수 상한을 예: k=10 으로.
- 현재: MIN_CORE_LINK=2 조건만 있고 halo 수 무제한.
- 목표: halo ≤ 10 유지 · citation block 크기 bounded.
- 예상 구현: 1~2시간. 재측정 1시간.

### B. **cg default 를 scene 으로 롤백 또는 scale-aware**

- 단순 롤백: `engine.ts::getCitationGroup()` default 'street' → 'scene'.
- scale-aware: 노드 수 기준 threshold (e.g. > 5000 nodes → scene, else street).
  런타임에 정보 있음 (this.store.getNodes().length).
- A 로 halo 를 묶어서 street 이 다시 경쟁력 있게 되는지 확인이 먼저.

### C. **P2-S6 option C: semantic gate** (근본 해결)

- LPA merge 조건에 BM25 topic overlap gate 추가.
- 구현 반일~1일. 회귀 리스크 있음.
- A 가 충분하면 후순위.

### D. **Variant divergence=0 정체 해결** (독립 축)

- Layer B (edge extension) · Layer C (spatial) 가 variant 에 반응 안 함.
- `diag-variant-divergence.ts` 가 이미 진단해놓음 — 왜 B/C 가 죽었는지 코드 추적
  필요. P0 이후 scene 활성화 규칙이 variant 무관하게 동일한 것 같음.

### E. **(Optional) cg=scene 의 1k baseline 측정**

- 현재 "1k 에서 cg=street 이 scene 보다 낫다" 는 #41 결과 있음. 하지만 scene 의
  1k bin 지표는 snapshot 에 없음. rollback 결정 전에 1k 에서 scene 을 측정해서
  scale-aware threshold 경계 확인.
- 간단: 60Q/1k 재측정 (~$0.60, 4분).

---

## 2. 권장 세션 시작 순서

1. `cd /Users/hoonkim/Desktop/agent-os/mcp-server && git status`
2. 이번 세션 변경 파일 (harness.ts + _proxy-setup.mjs + _proxy-probe.mjs +
   docs/SESSION-2026-04-21-*) 커밋 정리. #28 P2-S5 snapshot 아직 미커밋.
3. **E (1k cg=scene 측정)** 먼저 — rollback 결정에 필요한 데이터. 10분.
4. **A (halo Top-K clip)** 구현 + 10k 재측정. 2시간.
5. A 로 회귀 해소되면 → default 유지 (cg=street + halo clip).
   A 로 부족하면 → **B 또는 C**.

---

## 2.5. 원본 handoff (2026-04-20) carry-forward

> 이전 세션 (#41 production promotion) 에서 넘어온 항목들. 이번 세션에서
> 10k re-validation 만 돌렸기 때문에 아래는 **여전히 미해결**.

### B'. Ctor-env binding audit

- `engine.ts` 의 class field initializer 가 env 를 읽는 타이밍 이슈.
- `DOSI_*` env 를 import 시점이 아니라 ctor/runtime 에서 읽도록 감사.
- 구현 반일. 회귀 리스크 낮음.

### C'. Street formation semantic gate (P2-S6 option C)

- 이번 세션 1 번의 C 와 동일 — LPA merge 에 BM25 topic overlap gate.
- halo clip (A) 이 부족하면 fallback.

### D'. Label quality (TF-IDF reweighting)

- street label 이 frequent-but-generic 토큰에 쏠림. TF-IDF 로 재가중.
- citation 품질(특히 Bin) 에 영향 가능.

### E'. #28 P2-S5 snapshot commit

- 여전히 **미커밋**. 이번 세션 변경 (harness.ts 리팩터 + _proxy-setup.mjs +
  _proxy-probe.mjs + SESSION-2026-04-21-*) 더해짐. git hygiene 먼저.
- `git status` 에 18 modified + 다수 untracked + 7 unpushed commit.

### F'. 다른 DOSI layer 진입 (MOIM, planner)

- retrieval layer (A/B/C) 외의 축. 이번 세션 D (variant divergence=0) 와 연관.
- 새 서브시스템이라 scope 큼. A–D 정리 후.

---

## 3. 참고 파일

- `docs/SESSION-2026-04-21-10k-revalidation.md` — 이번 세션 상세 결과
- `docs/NEXT-SESSION-2026-04-22.md` — 이 문서
- `benchmark/results/ablation/ablation-2026-04-21T01-53-19-346Z.{json,md}` — 60Q QA trials
- `benchmark/results/diagnose/variant-divergence-10k.json` — layer A/B/C 진단
- `/tmp/dosi-scale-10k-keyword-1776710341/` — 10k persist dir (재사용 가능)
- `/tmp/qa-10k-ckpt.jsonl` — 240 trial checkpoint

---

## 4. 복붙용 프롬프트

> 이전 세션 (2026-04-21) 에서 10k 재측정 결과 #41 default (cg=street) 가 10k+
> 에서 회귀 확인 (Bin 51.7%→41.7%, Missing 20%→36.7%). 원인은 street halo
> 폭증 2.1→37.0. 이번 세션은 `docs/SESSION-2026-04-21-10k-revalidation.md`
> 확인 후 **A (halo Top-K clip) → 재측정** 또는 **E (1k cg=scene baseline
> 측정) + B (rollback 결정)** 진행. 10k persist dir 는 `/tmp/dosi-scale-10k-
> keyword-1776710341` 에 남아있으니 ingest 재사용 가능.
>
> **병행 carry-forward**: 원본 2026-04-20 handoff 의 B' (ctor-env audit),
> C' (P2-S6 semantic gate), D' (TF-IDF label), E' (#28 snapshot 커밋), F'
> (MOIM/planner) 도 미해결. 본 문서 §2.5 참고. 우선순위는 §1 의 A/B/C/D/E
> 가 위고, A 가 halo 문제를 해결하면 C'·D' 는 후순위. E' (git hygiene) 는
> 세션 시작 시 먼저 정리 권장.
