/**
 * V3 Street Rendering — 눈 진단 (2026-04-20).
 *
 * 목적:
 *   #33 QA ablation 에서 street handoff 가 −3.4pp Binary 회귀. 원인이
 *   (a) rendering layer (prompt 깨짐) 인지 (b) LLM reasoning 인지 판별하기 전,
 *   prompt 를 사람 눈으로 읽어 "눈에 띄게 망가졌는지" 체크. LLM 호출 없음.
 *
 * 출력: 각 질문당 3가지 prompt variant 를 사이드바이사이드 마크다운으로 dump.
 *   V1-baseline: DOSI_PROMPT_LAYOUT=flat    + DOSI_CITATION_GROUP=scene
 *   V3-legacy  : DOSI_PROMPT_LAYOUT=scene-grouped + DOSI_CITATION_GROUP=scene
 *   V3-street  : DOSI_PROMPT_LAYOUT=scene-grouped + DOSI_CITATION_GROUP=street
 *
 * 사용법:
 *   npx tsx src/diag-v3-street-eyeball.ts \
 *     --persist /tmp/dosi-scale-1k-keyword-s4-1776680660 \
 *     --data benchmark/data/longmemeval_s_cleaned.json \
 *     --questions 6 \
 *     --out /tmp/v3-street-eyeball.md
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { SpatialMemoryEngine } from './engine.js';

interface Args {
  persist: string;
  data: string;
  topK: number;
  questions: number;
  out: string;
}

function parseArgs(): Args {
  const get = (flag: string, def?: string): string | undefined => {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : def;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist required');
  const data = get('--data', 'benchmark/data/longmemeval_s_cleaned.json')!;
  const topK = parseInt(get('--topK', '10') ?? '10', 10);
  const questions = parseInt(get('--questions', '6') ?? '6', 10);
  const out = get('--out', '/tmp/v3-street-eyeball.md')!;
  return { persist, data, topK, questions, out };
}

interface LMEQuestion { id: string; question: string; expectedSessionIds: string[]; qType?: string }

function loadQuestions(dataPath: string, target: number): LMEQuestion[] {
  const abs = path.isAbsolute(dataPath) ? dataPath : path.resolve(process.cwd(), dataPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Array<any>;
  // 다양한 qType 가 섞이도록 — 순서대로 뽑되 type 별로 1-2개씩
  const byType = new Map<string, LMEQuestion[]>();
  for (const e of raw) {
    const q: LMEQuestion = {
      id: e.question_id,
      question: e.question,
      expectedSessionIds: e.answer_session_ids ?? [],
      qType: e.question_type ?? 'unknown',
    };
    const arr = byType.get(q.qType!) ?? [];
    arr.push(q);
    byType.set(q.qType!, arr);
  }
  // round-robin pick
  const out: LMEQuestion[] = [];
  const iters = Array.from(byType.values()).map((v) => v[Symbol.iterator]());
  while (out.length < target) {
    let any = false;
    for (const it of iters) {
      const nx = it.next();
      if (!nx.done) {
        out.push(nx.value);
        any = true;
        if (out.length >= target) break;
      }
    }
    if (!any) break;
  }
  return out;
}

async function renderOne(
  engine: SpatialMemoryEngine,
  query: string,
  topK: number,
  layout: 'flat' | 'scene-grouped',
  group: 'scene' | 'street'
): Promise<{ prompt: string; citationCount: number; shardCount: number; orphanShards: number; actualLayout: 'flat' | 'scene-grouped'; hasSceneGroupHeader: boolean }> {
  // 2026-04-20 bugfix: engine.promptLayout 은 ctor 시점에 env 로 1회 바인딩되므로
  //   process.env 를 여기서 바꿔도 no-op. setter 로 직접 주입.
  engine.setPromptLayout(layout);
  if (group === 'street') process.env.DOSI_CITATION_GROUP = 'street';
  else delete process.env.DOSI_CITATION_GROUP;

  // handoffMode: 'gamma' (프로덕션 default · retrieval 베이스라인 일치).
  // includeSceneShards: true (프로덕션 default · scene sibling 확장 살리기).
  //   #33 street handoff 재현은 별도 실험에서. 이 diag 는 "rendering 변화 isolation" 목적.
  const ctx = await engine.resolveContext(query, topK, { includeSceneShards: true, handoffMode: 'gamma' });
  const citations = ctx.citations ?? [];
  const shardCount = citations.reduce((a, c) => a + c.shards.length, 0);
  const orphan = citations.find((c) => c.sceneId === '__orphan__');
  // sanity: V3 layout 이 실제로 발동했는지 — "### 관련 기억 (scene 그룹)" 헤더 존재 확인.
  const hasSceneGroupHeader = /### 관련 기억 \(scene 그룹\)/.test(ctx.scenePrompt);
  return {
    prompt: ctx.scenePrompt,
    citationCount: citations.length,
    shardCount,
    orphanShards: orphan?.shards.length ?? 0,
    actualLayout: engine.getPromptLayout(),
    hasSceneGroupHeader,
  };
}

async function main() {
  const args = parseArgs();
  process.env.DOSI_DATA_DIR = path.resolve(args.persist);
  const { JsonStore } = await import('./storage.js');
  const store = new JsonStore(path.resolve(args.persist));
  const engine = new SpatialMemoryEngine(store);
  await (engine as any).rebuildIndex?.();
  await (engine as any).rebuildSpatial?.();

  const scenes = (engine as any).getAllScenes?.() ?? [];
  const shardClusters = store.getShardClusters();
  console.error(`[diag] shard clusters (v1): ${shardClusters.length}`);
  console.error(`[diag] spatial scenes (v2): ${scenes.length}`);

  const questions = loadQuestions(args.data, args.questions);
  console.error(`[diag] questions: ${questions.length}`);

  const lines: string[] = [];
  lines.push(`# V3 Street Rendering — 눈 진단`);
  lines.push(``);
  lines.push(`- persist: \`${args.persist}\``);
  lines.push(`- shard clusters (v1): ${shardClusters.length}`);
  lines.push(`- spatial scenes (v2): ${scenes.length}`);
  lines.push(`- topK: ${args.topK}, handoffMode: all`);
  lines.push(``);
  lines.push(`## 판독 기준`);
  lines.push(``);
  lines.push(`- **그룹 경계 합리성**: 각 scene# 안의 shard 들이 한 맥락인가?`);
  lines.push(`- **sceneSummary 품질**: LLM 이 읽고 쓸 만한 라벨인가 (ID 유출 아닌지)?`);
  lines.push(`- **orphan 쏠림**: __orphan__ scene 이 과반 shard 를 먹고 있는가?`);
  lines.push(`- **shard 중복**: 같은 shard 가 두 scene 에 걸려 prompt 가 뻥튀기됐는가?`);
  lines.push(``);
  lines.push(`---`);
  lines.push(``);

  for (const q of questions) {
    console.error(`  Q: ${q.id} — ${q.question.slice(0, 60)}…`);
    const v1 = await renderOne(engine, q.question, args.topK, 'flat', 'scene');
    const v3leg = await renderOne(engine, q.question, args.topK, 'scene-grouped', 'scene');
    const v3str = await renderOne(engine, q.question, args.topK, 'scene-grouped', 'street');

    lines.push(`## Q: \`${q.id}\` (${q.qType ?? 'unknown'})`);
    lines.push(``);
    lines.push(`> ${q.question}`);
    lines.push(``);
    lines.push(`| variant | layout (actual) | grouped header? | citations | shards | orphan |`);
    lines.push(`|---|---|---|---:|---:|---:|`);
    lines.push(`| V1 flat + scene | ${v1.actualLayout} | ${v1.hasSceneGroupHeader ? '✓' : '·'} | ${v1.citationCount} | ${v1.shardCount} | ${v1.orphanShards} |`);
    lines.push(`| V3 grouped + scene | ${v3leg.actualLayout} | ${v3leg.hasSceneGroupHeader ? '✓' : '·'} | ${v3leg.citationCount} | ${v3leg.shardCount} | ${v3leg.orphanShards} |`);
    lines.push(`| V3 grouped + street | ${v3str.actualLayout} | ${v3str.hasSceneGroupHeader ? '✓' : '·'} | ${v3str.citationCount} | ${v3str.shardCount} | ${v3str.orphanShards} |`);
    lines.push(``);
    lines.push(`### V1 flat + scene (baseline)`);
    lines.push(``);
    lines.push('```');
    lines.push(v1.prompt.slice(0, 4000));
    if (v1.prompt.length > 4000) lines.push(`… (${v1.prompt.length - 4000} chars truncated)`);
    lines.push('```');
    lines.push(``);
    lines.push(`### V3 grouped + scene (legacy group, V3 layout)`);
    lines.push(``);
    lines.push('```');
    lines.push(v3leg.prompt.slice(0, 4000));
    if (v3leg.prompt.length > 4000) lines.push(`… (${v3leg.prompt.length - 4000} chars truncated)`);
    lines.push('```');
    lines.push(``);
    lines.push(`### V3 grouped + street (full new path)`);
    lines.push(``);
    lines.push('```');
    lines.push(v3str.prompt.slice(0, 4000));
    if (v3str.prompt.length > 4000) lines.push(`… (${v3str.prompt.length - 4000} chars truncated)`);
    lines.push('```');
    lines.push(``);
    lines.push(`---`);
    lines.push(``);
  }

  fs.writeFileSync(args.out, lines.join('\n'), 'utf-8');
  console.error(`\n[diag] wrote ${lines.length} lines to ${args.out}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
