const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const generic = new Set(`先 先把 再 再说 继续 接 接着 下来 开发 开始 完成 做 做完 做好 处理 进行 吧 吗 呢 好 可以 请 帮 我 你 我们 我要 需要 根据 按 照 说的 上面 上述 刚才 这个 这些 那个 那些 其他 其它 之后 还 仍 剩 剩下 缺 缺少 差 什么 哪些 怎么 如何 多少 现在 当前 原 原来 原先 对比 项目 方案 计划 问题 功能 工作 任务 需求 步骤 下一步 了 的 得 地 和 与 及 或 有 是 到 不 没 该 要 看 看看 改 修复 改进
  a an and are as at be can could did do does else for from go going has have how i in is it keep me more next of on or our please should start still that the them then these they this those to up us was we were what when where which who will with would you your continue proceed missing left finish complete develop fix work task project plan step other also now`.split(/\s+/u));
const normalized = value => value.normalize('NFKC').toLowerCase();
const han = /\p{Script=Han}/u;

function recallText(text) {
  return text.split(/MemOS (?:历史参考。|普通库历史参考（)/u, 1)[0].trim();
}

function recallTerms(text) {
  const terms = new Set();
  for (const word of segmenter.segment(normalized(recallText(text).slice(0, 2000)))) {
    if (!word.isWordLike || generic.has(word.segment) || !/\p{L}|\d{2,}/u.test(word.segment)) continue;
    if (word.segment.length < 2 && !han.test(word.segment)) continue;
    terms.add(word.segment);
    if (terms.size === 16) break;
  }
  return [...terms];
}

function matchesRecallTopic(hit, terms, contextual) {
  const text = normalized(`${hit.title ?? ''}\n${hit.snippet ?? ''}`.slice(0, 2200));
  const words = new Set(Array.from(segmenter.segment(text), word => word.segment));
  const matches = terms.filter(term => han.test(term) ? text.includes(term) : words.has(term));
  if (!contextual) return matches.length > 0;
  if (matches.length < Math.min(2, terms.length)) return false;
  const hasIdentifier = terms.some(term => /[a-z]/u.test(term));
  return !hasIdentifier || matches.some(term => /[a-z]/u.test(term));
}

module.exports = { recallText, recallTerms, matchesRecallTopic };
