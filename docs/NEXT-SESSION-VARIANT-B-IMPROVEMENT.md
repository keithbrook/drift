# Next Session · 변종 B (slot district) 개선

## 컨텍스트 (이전 세션 결과)

`docs/SESSION-2026-04-25-domain-district.md` 참조. 핵심:

- **변종 B (slot district) 는 baseline r@5 = 72.4%** — product (72.8%) 와 동등, 변종 A entity (74.9%) 대비 −2.5pp
- 64 slot units · avg 3.69 memberships/shard · slot 분포 균형 (place 20.8 / time 9.8 / activity 23.1 / object 27.1 / person 19.2)
- slot 5 카테고리는 entity (~500) 대비 너무 거시적 — "(health, activity)" 가 marathon · running · meditation 모두 흡수
- **변종 B 의 가치는 retrieval 외부일 가능성** — §4.0c "MOIM 통합 시 reasoning ↑" 비전

## 두 갈래의 평가

변종 B 를 어떻게 평가할지 2 갈래:

### 갈래 X — Retrieval gain 향상 시도

slot taxonomy 자체를 더 정밀하게 만들어 entity 와 격차 줄이기.

### 갈래 Y — MOIM reasoning 효용 측정

retrieval 벤치 (LongMemEval) 가 아닌 downstream LLM reasoning 에서 slot inventory 의 가치 평가.

## 갈래 X · 실험 후보

### X.1 Slot taxonomy 세분화 (~1 시간)

현재 5 slot → 10~12 slot:

| 현재 5 slot | 세분화 안 |
|---|---|
| place | place_indoor / place_outdoor / place_geographic |
| time | time_point / time_duration / time_recurring |
| activity | activity_physical / activity_mental / activity_social |
| object | object_consumable / object_durable / object_information |
| person | person_family / person_professional / person_acquaintance |

**예상 효과**: slot units 가 64 → ~144 (12 domain × 12 slot). avg memberships/shard 가 3.69 →
6~8 정도로 증가. entity (19.76) 와는 여전히 격차 있지만 slot 신호 강도 ↑.

**구현**:
- `chunker.ts` SLOT_KEYWORDS 확장 (5 → 12)
- `Slot` type union 확장
- 기존 keyword 들 재배치 (place 의 일부를 indoor/outdoor 로)

### X.2 Slot 가중 (slot 별 다른 mult)

retrieval 에서 slot 별 신뢰도가 다를 수 있음:
- person, place, time 은 entity-like (구체) → 강한 boost
- activity, object 는 노이즈 많음 (cooking 이 너무 흔함) → 약한 boost

```ts
const SLOT_WEIGHT: Record<Slot, number> = {
  place: 1.2, time: 1.2, person: 1.2,
  activity: 0.8, object: 0.6,
};
```

### X.3 Entity + Slot 동시 boost (§4.0c 옵션 4 · 변종 A+B 조합)

```ts
if (boostMode === 'entity-slot') {
  const entityF = computeEntityFactor(...);   // ~500 cardinality
  const slotF = computeSlotFactor(...);        // ~64 cardinality
  addrFactor = entityF * 0.7 + slotF * 0.3;    // 가중합
}
```

기대: entity 가 정밀도 담당, slot 이 macro-context 담당 → 보완적. peak 75~76% 가능성.

## 갈래 Y · MOIM reasoning 효용 측정

slot 의 진짜 가치는 prompt 에 slot inventory 노출해서 LLM 이 구조적 reasoning 하도록 돕는 것.
LongMemEval retrieval 벤치는 이 효용을 측정 못 함.

### Y.1 Prompt rendering 통합

`prompt-renderer.ts` 에 slot 정보 노출:

```
## Scene: ${scene.summary}
- shards: ...
- slots present in this scene: place=Tokyo, time=last week, activity=marathon training,
  object=running shoes, person=running coach
```

LLM 이 위 inventory 를 참고해 더 구조적 답변 생성 기대.

### Y.2 LongMemEval QA ablation (60Q · ~$1.3)

- baseline (현재 prompt): slot 정보 없음
- slot-augmented prompt: slot inventory 추가
- LongMemEval 의 final answer accuracy 비교

기대 metric: Bin (전체 정답률), Halluc (환각), Missing (누락).
- slot 이 entity 정보를 구조화해서 전달하면 Halluc / Missing 감소 기대.

### Y.3 MOIM 통합 시점

DOMO 통합 시 MOIM 의 reasoning prompt 에 slot 인벤토리 활용. 별도 세션 (DOMO lite α 마무리 후).

## 권장 시작점

**갈래 X.3 (Entity + Slot 조합) 부터** — 가장 작고, 변종 A 의 peak 위에서 측정.
- 구현 ~30 LOC
- 측정 1 회 (10k 약 30분)
- 결과로 retrieval 측 ceiling 확인 가능

X.3 결과에 따라:
- 의미 있는 +Δ → X.1 / X.2 로 slot 자체 더 파보기
- 변화 없음 / 음수 → 갈래 Y 로 전환 (MOIM reasoning 측정)

## 측정 기준

- 갈래 X: baseline r@5 ≥ 75% 면 변종 A 와 동급. ≥ 76% 면 조합 효과 입증.
- 갈래 Y: QA Bin 정답률 baseline 대비 ≥ +2pp · Halluc/Missing 둘 중 하나 −3pp+

## 리스크

1. **Slot taxonomy 재설계가 임의적** — 어떤 카테고리로 쪼갤지 정답이 없음. 측정 후 iterate 전제.
2. **Entity + Slot 가중치 튜닝** — 0.7/0.3 외에도 0.5/0.5, 0.8/0.2 등 sweep 필요.
3. **Slot 정보 prompt overflow** — 모든 shard 의 slot inventory 가 token budget 위험.

## 절대 손대지 말 것

- 변종 A (entity district) 코드 — 오늘 새 peak 의 기반
- `rebuildSpatial` districtIds 보존 로직 — multi-membership 무너짐

## 출발 체크리스트

```bash
cd ~/Desktop/agent-os/mcp-server
git log --oneline -5

# 환경
unset NODE_OPTIONS NODE_EXTRA_CA_CERTS
export DOSI_DOMAIN_INFERENCE=embedding

# 현 변종 B 재현 (72.4% 기대)
DOSI_DISTRICT_MODE=slot DOSI_ADDRESS_BOOST_MULT=1.1 DOSI_BOOST_MODE=district \
DOSI_PER_QUERY_DUMP=/tmp/slot-replay.jsonl \
  npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
    --persist /tmp/p-slot-replay --topk 10 --all-variants
```
