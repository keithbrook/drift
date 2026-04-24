# MOIM 세션용 · DOMO lite scope Review 프롬프트

> **이 문서는 MOIM 개발 세션에서 복붙해서 사용하는 review 프롬프트입니다.**
> MOIM 세션의 역할은 DOMO lite scope 초안을 **MOIM 관점으로 검토**하고
> feedback 을 주는 것. 구현 지시가 아님.
>
> 사용 방법:
> 1. MOIM 개발 세션에 아래 "복붙용 프롬프트" 전체를 붙여넣음.
> 2. 필요하면 §참고 자료 3 개 문서도 함께 공유 (또는 세션에 로컬 경로로 노출).
> 3. 세션의 feedback 받아서 hoon 이 DOSI + MOIM 쪽 합치는 프롬프트 재작성.

---

## 복붙용 프롬프트 (↓ 여기부터)

```
역할: MOIM 개발 세션에서, DOSI 쪽 세션이 작성한 "DOMO lite scope 초안" 을
      MOIM 관점으로 review 해 줘. 구현 지시 아님 — feedback 만.

맥락:
  DOMO = MOIM (활성 추론·인용) + DOSI (공간 기억). DOMO 전체는 MUNGI 용 엔진
  이지만, 단기적으로 INSITE 라는 더 단순한 서비스에 "DOMO lite" 로 시범 적용.
  DOMO lite = MOIM 중심 + 단순화된 DOSI.

  DOSI 쪽 2026-04-24 Track 1 에서 확인된 사실 (요약):
  - DOSI 3-layer 중 Layer B (edge extension) · Layer C (spatial propagation)
    가 dead (variant divergence = 0).
  - 스케일 1k → 10k 에서 baseline r@5 80% → 66% 붕괴. DOSI 변형들이
    baseline (BM25) 대비 recall 열세.
  - halo Top-K clip 은 citation bloat 축소에만 기여, retrieval 기여 없음.
  - "DOSI 의 spatial structure 가 scale-robust retrieval" 주장이 현재 미검증.

  이 증거로 Path β (DOSI 축소 + MOIM 중심) 가 설득력 있어서 DOSI 쪽 세션이
  DOMO lite scope 초안을 작성. 내가 (hoon) 이걸 MOIM 관점으로 검토 받고
  양쪽 피드백을 합쳐서 최종 DOMO lite 설계 확정.

목표 (이 세션):
  아래 질문 7 개에 각각 답 + blocker 가 있으면 명시. 구현 금지.

참고 자료 (DOSI 저장소):
  - docs/PATH-BETA-DOMO-LITE-PROMPT.md
    → DOSI 측 Path β 구현 프롬프트. "Keep / Drop / Uncertain" 분류 포함.
  - docs/SESSION-2026-04-24-track1.md
    → halo clip · scale curve 실험 결과.
  - MOIM-TO-DOSI-HANDOFF.md §12 · §13 (MOIM 저장소의 GAP-REPORT.md 와 paired)
    → v0.1.7 의 sceneMembers[] 계약 초안.

질문들:

Q1. sceneMembers[] 계약
  MOIM-TO-DOSI-HANDOFF §13 에 제안된 SceneMember 인터페이스
  (streetLabel · coreShardIds · haloShardIds · ...) 가 MOIM v0.1.7 Pattern A
  (scene-gap detection) 요구를 충분히 지원하는가?
  - 누락된 필드가 있으면 이름 + 타입 + 이유 제안.
  - streetLabel 을 sceneId (또는 scene 식별자) 로 바꾸는 게 DOMO lite 에
    맞는가? (DOMO lite 에선 street 계층 제거 고려 중)

Q2. halo 제거가 Pattern A 에 주는 영향
  DOSI 에서 halo 를 default off 또는 제거 시:
  - Pattern A 의 gap 탐지 로직이 halo 에 의존하는 부분이 있나?
  - 있다면 fallback 은? 없다면 sceneMembers.haloShardIds 를 항상 빈 배열로
    둘지 필드 자체를 optional 로 내릴지?

Q3. street / district 계층 제거가 citation 조립에 주는 영향
  DOMO lite 에선 street · district 를 빼고 scene 만 남길 예정.
  - MOIM 이 street 단위로 citation 을 렌더하는 path 가 있으면 어디?
  - scene 만 남길 때 citation block 표현이 collapse 되는가 — UX 변화 있는가?
  - 문제 있으면 호환 계층 (예: sceneGroups[] 가상 필드) 제안 환영.

Q4. anchor handoff mode 제거
  DOSI Track 1 측정에서 handoffMode='anchor' 가 'all' 대비 −1.5~−5.2pp
  r@5 로 열세. DOMO lite 는 'all' 만 남길 예정.
  - MOIM 쪽 test (S14/S21/S25~S27 등) 에서 anchor 의존성 있으면 표시.
  - anchor path 가 특정 시나리오에서만 의미 있다면 feature flag 로 유지 가능.

Q5. DOMO lite 성능/latency 타겟 — MOIM side budget
  DOSI 쪽 타겟: LongMemEval --sample Bin ≥ 48% · p95 < 500ms.
  - MOIM 쪽 latency 비용 (Pattern A re-query 루프, 2-call rewriter 등) 을
    감안하면 전체 DOMO lite budget 은 어느 선이 합리적인가?
  - MOIM 단독 p95 예측치 공유해줘 — 합산 total budget 잡기 위함.

Q6. Upgrade path — DOMO lite → DOMO full
  Path α (full DOSI with Layer B/C 부활) 가 나중에 성공하면 DOMO lite 에서
  DOMO full 로 업그레이드 해야 함.
  - sceneMembers[] 계약이 미래 확장 (예: spatial hints · cross-shard edges)
    을 깨지 않고 수용할 수 있는가?
  - MOIM v0.1.8+ 에서 DOSI 가 추가 필드 채우면 점진 활용 가능한 설계인가?
  - contract 안정성 보장을 위해 지금 못박아야 할 필드 · 버저닝 규칙이 있으면 명시.

Q7. INSITE pilot 일정 & test ownership
  - MOIM v0.1.7 target ship 날짜 현재 어디쯤? 2 주 내 가능한가?
  - DOSI 쪽에서 무엇을 언제까지 받아야 MOIM 통합 unblock?
  - 통합 smoke test (DOMO lite 조립 경로) 는 MOIM 세션 / DOSI 세션 / 별도
    joint session 중 어디서 수행?

출력 형식:
  Q1~Q7 순서대로, 각 질문에:
    - 답 (3~5 문장)
    - verdict: [OK | 수정 필요 | blocker]
    - (수정 필요 시) 구체 제안: 필드/동작/이름/기본값 중 무엇을 어떻게
  마지막에 "전체 요약" 1 문단 + blocker 목록 (없으면 "없음").

금지:
  - mcp-server (DOSI 저장소) 파일 수정 금지. 있는 문서 읽기만.
  - MOIM 저장소에도 지금 단계에선 commit 하지 말고 feedback 만.
  - DOSI 실험 결과 재측정 / benchmark 실행 금지 (시간 · 비용 낭비).
  - "잘 모르겠다" 는 답 OK — 하지만 그 경우 "결정하기 위해 X 정보 필요" 로
    구체화해주기.

시작 전 확인:
  참고 자료 3 개 문서 읽고 Q1~Q7 맥락 파악 완료. 특히 MOIM v0.1.7 의
  Pattern A 설계 (ACTIVE-REASONING-DESIGN.md §1) 와 MOIM-TO-DOSI-HANDOFF.md
  §13 의 SceneMember 초안을 머리 속에 올려둔 상태에서 Q1 부터.
```

---

## 참고 자료 목록 (hoon 이 MOIM 세션에 공유)

### DOSI 저장소에서 복사 또는 링크

1. **docs/PATH-BETA-DOMO-LITE-PROMPT.md** — DOSI 쪽 Path β 구현 프롬프트.
   Keep/Drop/Uncertain 분류 · MOIM 계약 반영 계획 포함.

2. **docs/SESSION-2026-04-24-track1.md** — halo clip + scale curve 실험 결과.
   특히 §2.2 retrieval recall 표 · §3.2 DOSI 공간 구조 net-negative · §3.3
   Path decision 함의 부분.

3. **MOIM-TO-DOSI-HANDOFF.md §13** — MOIM v0.1.7 의 sceneMembers[] 초안.
   Pattern A (scene-gap detection) 설계 배경.

### MOIM 저장소에서 (MOIM 세션이 자체 참조)

4. **ACTIVE-REASONING-DESIGN.md §1** — Pattern A 설계 근거.
5. **GAP-REPORT.md §4.5** — v0.1.7 계약 결정 기록.
6. **test/scenarios.test.ts S14, S21, S25~S27** — sceneMembers 의존 시나리오.

---

## 이 review 완료 후 hoon 의 다음 action

- MOIM 세션이 답변 (Q1~Q7) 을 출력하면, DOSI 쪽 PATH-BETA-... 초안과 대조.
- 충돌 / blocker 식별 → 양쪽 세션에 반영할 변경점 목록 작성.
- 최종 "DOMO lite merged prompt" 를 hoon 이 작성 (DOSI + MOIM 양쪽 정보 통합).
- 그 merged prompt 를 DOSI 세션 (Path β 구현 담당) 에 제공.
