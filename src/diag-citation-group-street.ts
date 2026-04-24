/**
 * P2-S6-D · Citation Group Mode 비교 진단 (2026-04-20).
 *
 * 목적: DOSI_CITATION_GROUP=street 경로가 SceneCitation 을 다른 단위로
 *       묶는지, citation count·sceneSummary·shard distribution 차이 검증.
 *
 * 사용법:
 *   npx tsx src/diag-citation-group-street.ts \
 *     --persist /tmp/dosi-scale-1k-keyword-s4-1776680660 \
 *     --data benchmark/data/longmemeval_s_cleaned.json \
 *     --scale 1k --questions 5
 *
 * QA ablation 과는 독립 — 단순히 prompt 의 scene-grouped layout 이
 * 무엇을 그룹화하는지 비교.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { SpatialMemoryEngine } from './engine.js';

interface Args {
  persist: string;
  data: string;
  scale: '1k' | '10k' | '50k' | '100k';
  topK: number;
  questions: number;
}

function parseArgs(): Args {
  const get = (flag: string, def?: string): string | undefined => {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : def;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist required');
  const data = get('--data', 'benchmark/data/longmemeval_s_cleaned.json')!;
  const scaleRaw = get('--scale', '1k') ?? '1k';
  const topK = parseInt(get('--topK', '10') ?? '10', 10);
  const questions = parseInt(get('--questions', '5') ?? '5', 10);
  if (!['1k', '10k', '50k', '100k'].includes(scaleRaw)) {
    throw new Error(`--scale invalid: ${scaleRaw}`);
  }
  return { persist, data, scale: scaleRaw as Args['scale'], topK, questions };
}

const SCALE_TO_SESSIONS: Record<Args['scale'], number> = {
  '1k': 65, '10k': 640, '50k': 3200, '100k': 6400,
};

interface LMEQuestion { id: string; question: string; expectedSessionIds: string[] }

function loadQuestions(dataPath: string, target: number): LMEQuestion[] {
  const abs = path.isAbsolute(dataPath) ? dataPath : path.resolve(process.cwd(), dataPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Array<any>;
  // 단순 — 첫 N 질문만 추출 (sessionId 검증은 생략, retrieve 만 보면 됨)
  const out: LMEQuestion[] = [];
  for (const entry of raw) {
    out.push({ id: entry.question_id, question: entry.question, expectedSessionIds: entry.answer_session_ids ?? [] });
    if (out.length >= target) break;
  }
  return out;
}

async function main() {
  const args = parseArgs();
  process.env.DOSI_DATA_DIR = path.resolve(args.persist);
  const { JsonStore } = await import('./storage.js');
  const store = new JsonStore(path.resolve(args.persist));
  await (store as any).load?.();
  const engine = new SpatialMemoryEngine(store);
  await (engine as any).rebuildIndex?.();
  await (engine as any).rebuildSpatial?.();

  const scenes = (engine as any).getAllScenes?.() ?? [];
  console.error(`[diag] street scenes materialized: ${scenes.length}`);

  const allQuestions = loadQuestions(args.data, args.questions);
  console.error(`[diag] questions: ${allQuestions.length}\n`);

  for (const q of allQuestions) {
    console.log(`\n=== Q: ${q.id} — ${q.question.slice(0, 80)}${q.question.length > 80 ? '…' : ''} ===`);

    // 1) legacy mode
    delete process.env.DOSI_CITATION_GROUP;
    const ctxLegacy = await engine.resolveContext(q.question, args.topK, { includeSceneShards: false, handoffMode: 'all' });
    const cLegacy = ctxLegacy.citations ?? [];
    console.log(`  [legacy scene]  citations=${cLegacy.length}, total shards=${cLegacy.reduce((a, c) => a + c.shards.length, 0)}`);
    for (const c of cLegacy.slice(0, 3)) {
      console.log(`    · scene#${c.sceneMarker} (${c.reason}) "${c.sceneSummary.slice(0, 40)}…" — ${c.shards.length} shards${c.domain ? ` · ${c.domain}` : ''}`);
    }

    // 2) street mode
    process.env.DOSI_CITATION_GROUP = 'street';
    const ctxStreet = await engine.resolveContext(q.question, args.topK, { includeSceneShards: false, handoffMode: 'all' });
    const cStreet = ctxStreet.citations ?? [];
    console.log(`  [street]        citations=${cStreet.length}, total shards=${cStreet.reduce((a, c) => a + c.shards.length, 0)}`);
    for (const c of cStreet.slice(0, 3)) {
      console.log(`    · scene#${c.sceneMarker} (${c.reason}) "${c.sceneSummary.slice(0, 40)}…" — ${c.shards.length} shards${c.domain ? ` · ${c.domain}` : ''}`);
    }
    if (cStreet.some((c) => c.sceneId === '__orphan__')) {
      const orphan = cStreet.find((c) => c.sceneId === '__orphan__')!;
      console.log(`    · [orphan]      ${orphan.shards.length} shards (street 미배정)`);
    }
    delete process.env.DOSI_CITATION_GROUP;

    // 비교: 그룹 수 변화
    const delta = cStreet.length - cLegacy.length;
    console.log(`  Δ citation count: ${delta >= 0 ? '+' : ''}${delta} (street ${cStreet.length} vs legacy ${cLegacy.length})`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
