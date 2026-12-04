import { describe, expect, it } from 'vitest';
import { editSimilarity, jaccard, median, normalize, quantile, textFp, titleSimilar, tokenize } from './normalize';

describe('normalize（必须与 docs/kb/build.mjs 逐字一致）', () => {
  it('去空白与标点、全半角、小写', () => {
    expect(normalize('高数 作业，第三章！')).toBe('高数作业第三章');
    expect(normalize('ＣＳＣＦ 刷题')).toBe('cscf刷题');
    expect(normalize('复习（第２章）')).toBe('复习第2章');
  });

  it('数字与单位归一：小时折成 min', () => {
    expect(normalize('跑步1.5小时')).toBe('跑步90min');
    expect(normalize('写稿40分钟')).toBe('写稿40min');
    expect(normalize('跑5公里')).toBe('跑5km');
    expect(normalize('开会1h')).toBe('开会60min');
  });

  it('指纹稳定且可区分', () => {
    expect(textFp('高数作业')).toBe(textFp('高数 作业！'));
    expect(textFp('高数作业')).not.toBe(textFp('英语作业'));
  });
});

describe('标题相似（PRD §4.4 步 2）', () => {
  it('Jaccard ≥0.5 或编辑距离归一 ≥0.7 命中', () => {
    expect(titleSimilar('考研数学复习', '考研数学 复习').hit).toBe(true);
    expect(titleSimilar('线性代数作业', '线性代数 作业 第三章').hit).toBe(true);
    expect(titleSimilar('高数作业', '英语阅读').hit).toBe(false);
    expect(jaccard(tokenize('），。'), tokenize('复习'))).toBe(0);
  });

  it('编辑相似度边界', () => {
    expect(editSimilarity('实验报告', '实验报告')).toBe(1);
    expect(editSimilarity('', 'abc')).toBe(0);
    expect(median([3, 1, 2])).toBe(2);
    expect(quantile([], 0.5)).toBeNull();
  });
});
