/**
 * JSON 파일 기반 영속 스토리지.
 *
 * IndexedDB 대신 단순 JSON 파일. MCP 서버는 Node.js에서 실행되므로
 * fs를 직접 사용. 변경 시 debounced write.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { MemoryGraph, Shard, Scene, GraphNode, GraphEdge, SpatialAddress, StreetMembership } from './types.js';

const SAVE_DEBOUNCE_MS = 500;

export class JsonStore {
  private graphPath: string;
  private shardsPath: string;
  private scenesPath: string;
  private graph: MemoryGraph;
  private shards: Shard[];
  private scenes: Scene[];
  private _saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bulk ingest mode — true이면 scheduleSave no-op (호출자가 flush() 명시). */
  private _bulkMode = false;

  setBulkMode(enabled: boolean): void {
    this._bulkMode = enabled;
  }

  /** Bulk mode 종료 후 메모리 상태를 디스크에 일괄 기록. */
  flush(): void {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this.writeJson(this.graphPath, this.graph);
    this.writeJson(this.shardsPath, this.shards);
    this.writeJson(this.scenesPath, this.scenes);
  }

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.graphPath = join(dataDir, 'graph.json');
    this.shardsPath = join(dataDir, 'shards.json');
    this.scenesPath = join(dataDir, 'scenes.json');
    this.graph = this.loadJson(this.graphPath, {
      nodes: [],
      edges: [],
      domains: {},
    } as MemoryGraph);
    this.shards = this.loadJson(this.shardsPath, [] as Shard[]);
    this.scenes = this.loadJson(this.scenesPath, [] as Scene[]);
  }

  // ── Graph ──────────────────────────────────────

  getNodes(): GraphNode[] {
    return this.graph.nodes;
  }

  getEdges(): GraphEdge[] {
    return this.graph.edges;
  }

  getDomains(): Record<string, { label: string; color: string }> {
    return this.graph.domains;
  }

  getNode(id: string): GraphNode | undefined {
    return this.graph.nodes.find((n) => n.id === id);
  }

  addNode(node: GraphNode): void {
    const existing = this.graph.nodes.findIndex((n) => n.id === node.id);
    if (existing >= 0) {
      this.graph.nodes[existing] = node;
    } else {
      this.graph.nodes.push(node);
    }
    this.scheduleSave('graph');
  }

  removeNode(id: string): boolean {
    const before = this.graph.nodes.length;
    this.graph.nodes = this.graph.nodes.filter((n) => n.id !== id);
    this.graph.edges = this.graph.edges.filter(
      (e) => e.source !== id && e.target !== id
    );
    if (this.graph.nodes.length !== before) {
      this.scheduleSave('graph');
      return true;
    }
    return false;
  }

  addEdge(edge: GraphEdge): void {
    if (this._bulkMode) {
      // bulk 호출자가 중복 체크 책임 — O(edges) 스캔 생략
      this.graph.edges.push(edge);
      return;
    }
    const exists = this.graph.edges.some(
      (e) => e.source === edge.source && e.target === edge.target
    );
    if (!exists) {
      this.graph.edges.push(edge);
      this.scheduleSave('graph');
    }
  }

  setDomain(
    name: string,
    meta: { label: string; color: string }
  ): void {
    this.graph.domains[name] = meta;
    this.scheduleSave('graph');
  }

  touchNode(id: string): void {
    const node = this.graph.nodes.find((n) => n.id === id);
    if (node) {
      node.lastReferencedAt = Date.now();
      this.scheduleSave('graph');
    }
  }

  /** 노드에 주소 기록. */
  updateNodeAddress(id: string, address: SpatialAddress): void {
    const node = this.graph.nodes.find((n) => n.id === id);
    if (node) {
      node.address = address;
      this.scheduleSave('graph');
    }
  }

  /** 노드에 스트리트 소속 기록. */
  updateNodeStreet(id: string, street: StreetMembership): void {
    const node = this.graph.nodes.find((n) => n.id === id);
    if (node) {
      node.street = street;
      this.scheduleSave('graph');
    }
  }

  // ── Scenes ─────────────────────────────────────

  getScenes(): Scene[] {
    return this.scenes;
  }

  getScene(id: string): Scene | undefined {
    return this.scenes.find((s) => s.id === id);
  }

  addScene(scene: Scene): void {
    const existing = this.scenes.findIndex((s) => s.id === scene.id);
    if (existing >= 0) {
      this.scenes[existing] = scene;
    } else {
      this.scenes.push(scene);
    }
    this.scheduleSave('scenes');
  }

  /** scene에 shard를 추가 (양방향 연결). */
  linkShardToScene(shardId: string, sceneId: string): void {
    const scene = this.scenes.find((s) => s.id === sceneId);
    if (scene && !scene.shardIds.includes(shardId)) {
      scene.shardIds.push(shardId);
      scene.updatedAt = Date.now();
      this.scheduleSave('scenes');
    }
    const shard = this.shards.find((s) => s.id === shardId);
    if (shard && !shard.anchorSceneIds.includes(sceneId)) {
      shard.anchorSceneIds.push(sceneId);
      this.scheduleSave('shards');
    }
  }

  /** shard가 속한 scene 목록. */
  getScenesForShard(shardId: string): Scene[] {
    return this.scenes.filter((s) => s.shardIds.includes(shardId));
  }

  /** scene에 속한 shard 목록. */
  getShardsForScene(sceneId: string): Shard[] {
    const scene = this.scenes.find((s) => s.id === sceneId);
    if (!scene) return [];
    return this.shards.filter((s) => scene.shardIds.includes(s.id));
  }

  // ── Shards ─────────────────────────────────────

  getShards(): Shard[] {
    return this.shards;
  }

  addShard(shard: Shard): void {
    this.shards.push(shard);
    this.scheduleSave('shards');
  }

  getShardsForNode(nodeId: string): Shard[] {
    return this.shards.filter((s) => s.anchorNodeIds.includes(nodeId));
  }

  getRecentShards(limit = 20): Shard[] {
    return [...this.shards]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  // ── Persistence ────────────────────────────────

  /** 즉시 저장 (shutdown 시) */
  saveNow(): void {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this.writeJson(this.graphPath, this.graph);
    this.writeJson(this.shardsPath, this.shards);
    this.writeJson(this.scenesPath, this.scenes);
  }

  private scheduleSave(target: 'graph' | 'shards' | 'scenes'): void {
    if (this._bulkMode) return; // bulk 모드에선 flush() 수동 호출 시에만 기록
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      // 전부 저장 (단순화)
      this.writeJson(this.graphPath, this.graph);
      this.writeJson(this.shardsPath, this.shards);
      this.writeJson(this.scenesPath, this.scenes);
      this._saveTimer = null;
    }, SAVE_DEBOUNCE_MS);
  }

  private loadJson<T>(path: string, fallback: T): T {
    if (!existsSync(path)) return fallback;
    try {
      const raw = readFileSync(path, 'utf-8');
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private writeJson(path: string, data: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data, null, 2), 'utf-8');
  }
}
