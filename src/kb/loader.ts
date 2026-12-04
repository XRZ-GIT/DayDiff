// KB 装载：docs/kb/dist/kb.json → IndexedDB（次包，不进首包）
// 紧凑形态 = 列名 + 定长数组，见 docs/kb/build.mjs 的 kbJson.cols；这里负责还原成行对象。
// 装载是幂等的：kb_version 相同就整段跳过，避免每次冷启重写 2.5k 行。
// 词典作为静态资源随产物走（public/kb.json，由 scripts/sync-kb.mjs 从 docs/kb 同步过来）。
// 上一版这里 import 的是工作区另一侧的 docs/kb/dist/kb.json?url——跨仓引用让 rike/web 无法独立构建（feature-gap §6.6）。
const kbUrl = (import.meta.env.BASE_URL ?? './') + 'kb.json';
import { bulkPut, settingGet, settingSet, transact } from '../db/db';
import type { AspectRow, EntityAliasRow, EntityRow, LexiconRow, VagueTermRow } from '../types';

export interface KbJson {
  kb_version: number;
  built_at: string;
  cols: Record<string, string[]>;
  aspects: [string, string | null, string, string | null][];
  entities: [string, string, string | null, string][];
  lexicon: [string, string, string | null, string | null, string | null, 0 | 1][];
  aliases: [string, string, string][];
  conflicts: [string, string, string][];
  vague: [string, string[], string[], number, string][];
  /** 万能动词表（vague.json universal_verbs 原样带出）：具象度条件 1 的判据词表 */
  verbs?: { list: string[]; rule: string };
  /**
   * 知识库蒸馏时那 13 层各自算哪个底图模板（campus / labor / office / service / null）。
   * 「人群」已经不是用户能选的东西（11-24），这张表只用来把 13 层的词折算进 4 个模板层。
   */
  persona_template: Record<string, string | null>;
  personas: { preset_id: string; persona: string; age_band: string | null; template: string | null; activities: number }[];
}

export interface KbStats { aspects: number; entities: number; lexicon: number; aliases: number; conflicts: number; vague: number }

let meta: KbJson | null = null;

/** 具象度评分要用的万能动词表；kb 还没装载时给空数组，判据退化为「名词堆砌 + vague_terms」两条。 */
export function kbVerbs(k?: KbJson | null): string[] {
  return (k ?? meta)?.verbs?.list ?? [];
}

export async function fetchKbMeta(): Promise<KbJson> {
  if (meta) return meta;
  const res = await fetch(kbUrl);
  if (!res.ok) throw new Error('KB 装载失败：' + res.status + ' ' + kbUrl);
  meta = (await res.json()) as KbJson;
  return meta;
}

export function kbRows(k: KbJson) {
  const aspects: AspectRow[] = k.aspects.map(([id, parent_id, label, preset_id], i) =>
    ({ id, parent_id, label, preset_id, sort: i }));
  const entities: EntityRow[] = k.entities.map(([id, name, aspect, preset_id]) =>
    ({ id, name, aspect, preset_id, created_at: k.built_at }));
  const lexicon: LexiconRow[] = k.lexicon.map(([norm_term, display, aspect, verb_class, entity, confirmed]) =>
    ({ norm_term, display, aspect, verb_class, entity, src: 'preset' as const, hits: 0, confirmed, updated_at: k.built_at }));
  const aliases: EntityAliasRow[] = k.aliases.map(([alias_norm, preset_id, entity_id]) =>
    ({ alias_norm, preset_id, entity_id, src: 'preset' }));
  const vague: VagueTermRow[] = k.vague.map(([norm_term, missing, candidates, concreteness_max, probe]) =>
    ({ norm_term, missing: missing.join(','), candidates: candidates.join(','), concreteness_max, probe, updated_at: k.built_at }));
  return { aspects, entities, lexicon, aliases, vague };
}

/** 装载（或升级）本地词典；返回实际写入的规模。
 *  传 source 可跳过 fetch——单测与「构建期内联」的部署形态都走这条缝。 */
export async function installKb(force = false, source?: KbJson): Promise<KbStats | null> {
  const k = source ?? (await fetchKbMeta());
  meta = k;                                    // 让 loadIndex 的层折算查询命中同一份，不再发一次请求
  const stored = await settingGet('kb_version');
  if (!force && stored === String(k.kb_version)) return null;
  const r = kbRows(k);
  await bulkPut('aspect', r.aspects);
  await bulkPut('entity', r.entities);
  await bulkPut('entity_alias', r.aliases);
  await bulkPut('vague_term', r.vague);
  await transact(['lexicon', 'lexicon_conflict'], 'readwrite', async (tx) => {
    // 用户改过的行（src=manual/model、confirmed=1、hits>0）不能被预置覆盖——K4 回流比种子值钱
    const existing = (await tx.objectStore('lexicon').getAll()) as LexiconRow[];
    const dirty = new Set(existing.filter(v => v.src !== 'preset' || v.confirmed === 1 || v.hits > 0).map(v => v.norm_term));
    for (const row of r.lexicon) if (!dirty.has(row.norm_term)) tx.objectStore('lexicon').put(row).catch(() => {});
    const conflicts = (await tx.objectStore('lexicon_conflict').getAll()) as { norm_term: string; a: string; b: string }[];
    const known = new Set(conflicts.map(c => c.norm_term + '|' + c.a + '|' + c.b));
    for (const [norm_term, a, b] of k.conflicts) {
      if (known.has(norm_term + '|' + a + '|' + b)) continue;
      tx.objectStore('lexicon_conflict').put({ norm_term, a, b, seen_cnt: 1, resolved: 0 }).catch(() => {});
    }
  });
  await settingSet('kb_version', String(k.kb_version));
  return { aspects: r.aspects.length, entities: r.entities.length, lexicon: r.lexicon.length, aliases: r.aliases.length, conflicts: k.conflicts.length, vague: r.vague.length };
}
