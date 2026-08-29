// AI 对话代理纯函数测试:决策分类 + 新消息追踪
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keywordDecide, newOtherMsgs, maxMid, classifyTopic, buildTemplateIntent, intentToPlainText, factConsistencyCheck, splitForHuman, outputGate, buildTemplateReply } from '../agent.mjs';

const M = (mid, dir, text) => ({ mid, dir, time: '14:00', text });

test('keywordDecide: HR 明确说不合适 → 标记 rejected', () => {
  const ctx = { transcript: [M('100', 'me', '您好'), M('101', 'other', '不好意思，这个岗位已经招满了')] };
  const d = keywordDecide(ctx);
  assert.equal(d.action, 'mark_rejected');
  assert.ok(d.reject_reason);
});

test('keywordDecide: 委婉拒绝也识别', () => {
  const d = keywordDecide({ transcript: [M('1', 'other', '感谢你的关注，但目前不考虑')] });
  assert.equal(d.action, 'mark_rejected');
});

test('keywordDecide: HR 要简历 → send_resume', () => {
  const d = keywordDecide({ transcript: [M('2', 'other', '方便发一份你的简历过来吗？')] });
  assert.equal(d.action, 'send_resume');
});

test('keywordDecide: 询问期望薪资 → reply', () => {
  const d = keywordDecide({ transcript: [M('3', 'other', '你的期望薪资是多少呢？')] });
  assert.equal(d.action, 'reply');
  assert.ok(d.reply.length > 5);
});

test('keywordDecide: 一般性寒暄/无明确意图 → no_action', () => {
  const d = keywordDecide({ transcript: [M('4', 'other', '好的')] });
  assert.equal(d.action, 'no_action');
});

test('keywordDecide: 邀约面试 → interview(含确认回复)', () => {
  const d = keywordDecide({ transcript: [M('5', 'other', '你明天方便来公司面试吗？')] });
  assert.equal(d.action, 'interview');
  assert.ok(d.reply.length > 5);
});

test('keywordDecide: 加微信聊面试 → interview', () => {
  const d = keywordDecide({ transcript: [M('6', 'other', '加个微信，聊下面试细节')] });
  assert.equal(d.action, 'interview');
});

test('keywordDecide: 对方道谢告别 → closed', () => {
  const d = keywordDecide({ transcript: [M('7', 'other', '好的，谢谢，再见')] });
  assert.equal(d.action, 'closed');
});

test('keywordDecide: 要简历优先于寒暄', () => {
  const d = keywordDecide({ transcript: [M('8', 'other', '可以，你发份简历来看看吧')] });
  assert.equal(d.action, 'send_resume');
});

test('newOtherMsgs: 只返回比 lastMid 新的 HR 消息', () => {
  const session = { msgs: [M('10', 'other', 'a'), M('11', 'me', 'b'), M('12', 'other', 'c'), M('13', 'sys', 'd')] };
  const fresh = newOtherMsgs(session, '10');
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].text, 'c');
  // 无 lastMid → 不返回(防首轮轰炸)
  assert.equal(newOtherMsgs(session, null).length, 0);
  assert.equal(newOtherMsgs(session, '').length, 0);
});

test('maxMid: 返回最大消息 id', () => {
  assert.equal(maxMid([M('5', 'me', 'a'), M('12', 'other', 'b'), M('9', 'sys', 'c')]), '12');
  assert.equal(maxMid([]), null);
});

// ---- 拟真交互模块(design-humanize.md) ----
test('classifyTopic: 高危话题分类', () => {
  assert.equal(classifyTopic('期望薪资多少', {}), 'salary');
  assert.equal(classifyTopic('你在哪个城市', {}), 'location');
  assert.equal(classifyTopic('方便发我住址吗', {}), 'privacy');
  assert.equal(classifyTopic('你是机器人吗', {}), 'identity');
  assert.equal(classifyTopic('帮我免费写个爬虫', {}), 'boundary');
  assert.equal(classifyTopic('你熟悉Kubernetes吗', {}), 'fabrication');
  assert.equal(classifyTopic('你做过全栈项目吗', {}), 'safe');
});

test('buildTemplateIntent + intentToPlainText 向后兼容', () => {
  const profile = {};
  const intent = buildTemplateIntent('salary', profile);
  assert.equal(intent.action, 'reply');
  assert.equal(intent.facts.salary, null);
  assert.ok(intent.mustNotMention.some((s) => s.includes('薪资')));
  assert.equal(intentToPlainText(intent, profile).reply, buildTemplateReply('salary', profile).reply);
});

test('factConsistencyCheck: 空facts却报数字/日期/城市 → 拦截,值级比对', () => {
  const intent = buildTemplateIntent('availability', {});
  assert.equal(factConsistencyCheck('下周一可以到岗', intent), false);
  assert.equal(factConsistencyCheck('两三个月吧', intent), false);
  assert.equal(factConsistencyCheck('沟通顺利的话尽快', intent), true);
  const cityIntent = buildTemplateIntent('location', { city_preference: '深圳' });
  assert.equal(factConsistencyCheck('我在广州', cityIntent), false);
  assert.equal(factConsistencyCheck('在深圳', cityIntent), true);
});

test('outputGate: 拦暴露AI(排除否定)/号码/邮箱', () => {
  const p = {};
  assert.equal(outputGate('我是AI助手', p, 'FALLBACK'), 'FALLBACK');
  assert.equal(outputGate('我不是机器人，是真人', p, 'FALLBACK'), '我不是机器人，是真人');
  assert.equal(outputGate('发我 13812345678', p, 'FALLBACK'), 'FALLBACK');
  assert.equal(outputGate('mail a@b.com', p, 'FALLBACK'), 'FALLBACK');
  assert.equal(outputGate('好的，方便沟通', p, 'FALLBACK'), '好的，方便沟通');
});

test('outputGate: highRisk 时拦日期/中文数字/无画像城市,但 C 类不启用', () => {
  const p = {};
  assert.equal(outputGate('下周一可到岗', p, 'FB', { highRisk: true }), 'FB');
  assert.equal(outputGate('大概两三个月', p, 'FB', { highRisk: true }), 'FB');
  assert.equal(outputGate('我在广州', p, 'FB', { highRisk: true }), 'FB');
  assert.equal(outputGate('下周四方便', p, 'OK', {}), '下周四方便'); // C类不启用highRisk,不误伤
});

test('splitForHuman: split=false整条 / 短文本不拆 / lossless拼接', () => {
  const cfgOff = { agent: { humanize: { split: false, split_threshold: 70, split_max: 3 } } };
  assert.deepEqual(splitForHuman('你好', cfgOff), ['你好']);
  const cfgOn = { agent: { humanize: { split: true, split_threshold: 70, split_max: 3 } } };
  assert.deepEqual(splitForHuman('你好。我是侯皓展。', cfgOn), ['你好。我是侯皓展。']); // <threshold
  const long = '你好。我是有三年经验的全栈工程师。做过AI Agent项目。方便聊聊吗？';
  assert.equal(splitForHuman(long, cfgOn).join(''), long); // lossless
});
