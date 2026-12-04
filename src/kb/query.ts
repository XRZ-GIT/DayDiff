// L-1 的本地词典层：设备端查表，不进 prompt、零成本（analytics §4.4 K1/K2、§6）
// 可见性口径按 §4.3「子层随场景模板加载」：通用子层 + 当前模板注入的子层，别的模板注入的子层在这里查不到。
// 11-24 用户把「人群」这一维删了（不应该定义人群），所以这里唯一的键就是 active_template——模板 id 先折算成注入层名。
import { all, get, put, settingGet } from '../db/db';
import { fetchKbMeta } from './loader';
import { kbLayerOf } from '../core/templates';
import { normalize } from '../core/normalize';
import type { AspectRow, EntityAliasRow, LexiconRow, VagueTermRow } from '../types';

export interface DictHit {
  norm_term: string;
  aspect: string | null;
  verb_class: string | null;
  entity: string | null;
  confirmed: 0 | 1;
  matched: 'exact' | 'substring';
}

export interface KbIndex {
  /** 当前可见的注入层名（kb 里 aspect/entity_alias 的 preset_id 那一列折算出来的），不是模板 id */
  template: string | null;
  kbVersion: number;
  lex: Map<string, LexiconRow>;
  alias: Map<string, string>;          // alias_norm -> entity_id（已按 manual > 当前底图那层 > core 收敛）
  entityAspect: Map<string, string | null>;
  entityName: Map<string, string>;
  vague: Map<string, VagueTermRow>;
}

let cache: KbIndex | null = null;

function aspectVisible(a: AspectRow, template: string | null): boolean {
  if (a.parent_id === null) return true;                       // 6 个顶层恒定可见
  if (!a.preset_id) return true;                               // 通用子层
  if (!template) return false;                                 // core 之外的模板注入层，非本模板不可见
  return a.preset_id.split(',').includes(template);
}

const SRC_RANK: Record<string, number> = { manual: 3, model: 2, cooccur: 2, imported: 1, preset: 0 };

/**
 * 装载当前模板可见的索引；模板或 kb_version 变了才重建（冷启约 3ms/2.5k 行）。
 * 通用层（core）永远可见，另外只放开「当前模板注入的那一层」——没导模板就只认通用词。
 * `alias` 表里的 preset_id 还是知识库蒸馏时的 13 层 id：那一维不再给用户选，只按「属于哪个模板」折算进可见性。
 */
export async function loadIndex(layer?: string | null): Promise<KbIndex> {
  const kb = await fetchKbMeta();
  const active = layer === undefined ? kbLayerOf(await settingGet('active_template')) : layer;
  if (cache && cache.template === active && cache.kbVersion === kb.kb_version) return cache;

  const aspects = await all('aspect');
  const visible = new Set(aspects.filter(a => aspectVisible(a, active)).map(a => a.id));
  const lexRows = (await all('lexicon')).filter(r => r.aspect === null || visible.has(r.aspect));

  const entities = await all('entity');
  const entityAspect = new Map<string, string | null>(entities.map(e => [e.id, e.aspect]));
  const entityName = new Map<string, string>(entities.map(e => [e.id, e.name]));

  // 别名解析顺序：manual > 当前模板层 > core（kb/README §7 缺口2 的运行时那一半）
  const alias = new Map<string, { id: string; rank: number }>();
  const aliasRows = (await all('entity_alias')) as EntityAliasRow[];
  const layerOwn = (pid: string): number => {
    if (pid === 'core') return 1;
    return active !== null && kb.persona_template[pid] === active ? 2 : 0;
  };
  for (const r of aliasRows) {
    const own = layerOwn(r.preset_id);
    if (!own) continue;
    const rank = (SRC_RANK[r.src] ?? 0) * 10 + own;
    const has = alias.get(r.alias_norm);
    if (!has || rank > has.rank) alias.set(r.alias_norm, { id: r.entity_id, rank });
  }

  cache = {
    template: active,
    kbVersion: kb.kb_version,
    lex: new Map(lexRows.map(r => [r.norm_term, r])),
    alias: new Map([...alias].map(([k, v]) => [k, v.id])),
    entityAspect,
    entityName,
    vague: new Map((await all('vague_term')).map(r => [r.norm_term, r])),
  };
  return cache;
}

export function resetIndexCache(): void { cache = null; }

/** 查一个自由文本：先整串精确命中，再退到「最长包含词」。
 *  命中即 src='dict'（analytics §4.4：本地查表不进模型）；查不到返回 null，交给规则层/模型层。
 */
export async function lookupText(text: string, idx?: KbIndex): Promise<DictHit | null> {
  const i = idx ?? (await loadIndex());
  const nt = normalize(text);
  if (!nt) return null;
  const exact = i.lex.get(nt);
  if (exact) return { norm_term: exact.norm_term, aspect: exact.aspect, verb_class: exact.verb_class, entity: exact.entity, confirmed: exact.confirmed, matched: 'exact' };
  let best: LexiconRow | null = null;
  for (const [term, row] of i.lex) {
    if (term.length < 2 || !nt.includes(term)) continue;
    if (!best || term.length > best.norm_term.length) best = row;
  }
  if (!best) return null;
  return { norm_term: best.norm_term, aspect: best.aspect, verb_class: best.verb_class, entity: best.entity, confirmed: best.confirmed, matched: 'substring' };
}

/** 别名 → entity：S2/S3 的「同一件事排了 3 次」全靠这一步收敛（§4.5 规则3） */
export async function resolveEntity(name: string, idx?: KbIndex): Promise<{ id: string; aspect: string | null; label: string } | null> {
  const i = idx ?? (await loadIndex());
  const an = normalize(name);
  const id = i.alias.get(an) ?? (i.entityName.has(an) ? an : null);
  if (!id) return null;
  return { id, aspect: i.entityAspect.get(id) ?? null, label: i.entityName.get(id) ?? name };
}

export async function vagueOf(text: string, idx?: KbIndex) {
  const i = idx ?? (await loadIndex());
  return i.vague.get(normalize(text)) ?? null;
}

/** 命中计数：§4.4 的瘦身依据——hits=0 的词比 warn 更值得看 */
export async function bumpHits(normTerms: string[]): Promise<void> {
  for (const t of normTerms) {
    const row = await get('lexicon', t);
    if (row) await put('lexicon', { ...row, hits: row.hits + 1, updated_at: new Date().toISOString() });
  }
}

/** 给 L-1 提示词用的标签闭包：6 顶层 + 当前模板可见子层 + 5 动词类 + 8 周期类 ≈30 个标签，与人群数无关 */
export async function labelVocabulary(idx?: KbIndex): Promise<{ aspects: { id: string; label: string }[]; verbs: string[]; categories: string[] }> {
  const i = idx ?? (await loadIndex());
  const aspects = (await all('aspect'))
    .filter(a => aspectVisible(a, i.template))
    .sort((a, b) => a.sort - b.sort)
    .map(a => ({ id: a.id, label: a.label }));
  return {
    aspects,
    verbs: ['produce', 'study', 'admin', 'communicate', 'other'],
    categories: ['class', 'shift', 'meeting', 'habit', 'commute', 'family', 'work', 'other'],
  };
}
