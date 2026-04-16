/**
 * JSON 파일 기반 영속 스토리지.
 *
 * IndexedDB 대신 단순 JSON 파일. MCP 서버는 Node.js에서 실행되므로
 * fs를 직접 사용. 변경 시 debounced write.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { MemoryGraph, Shard, GraphNode, GraphEdge } from './types.js';

const SAVE_DEBOUNCE_MS = 500;

export class JsonStore {
  private graphPath: string;
  private shardsPath: string;
  private graph: MemoryGraph;
  private shards: Shard[];
  private _saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.graphPath = join(dataDir, 'graph.json');
    this.shardsPath = join(dataDir, 'shards.json');
    this.graph = this.loadJson(this.graphPath, {
      nodes: [],
      edges: [],
      domains: {},
    } as MemoryGraph);
    this.shards = this.loadJson(this.shardsPath, [] as Shard[]);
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
  }

  private scheduleSave(target: 'graph' | 'shards'): void {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      if (target === 'graph' || target === 'shards') {
        // 둘 다 저장 (단순화)
        this.writeJson(this.graphPath, this.graph);
        this.writeJson(this.shardsPath, this.shards);
      }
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
