// agent.mjs — AI 对话代理:监听聊天会话新回复 → LLM 生成回复/发简历/标记不合适
// 用法:
//   node agent.mjs once          # 跑一轮扫描(有 LLM key 用 LLM,否则关键词兜底)
//   node agent.mjs loop          # 持续监听(默认每 90s 一轮,含静默时段与限频)
//   node agent.mjs once --mock   # 强制用关键词规则(不调 LLM,便于测试)
//
// 行为:
//   - 首次扫描(会话无记录)只登记监听状态,不回复 —— 避免对历史会话轰炸
//   - 之后发现新的 HR 回复 → LLM 判定动作:
//       reply         生成回复并发送(基于简历画像,不编造)
//       send_resume   HR 要简历 → 自动发简历请求
//       mark_rejected HR 说不合适/已招满 → 标记 reject 并停止投入
//       no_action     无需回复
//   - 安全护栏:不暴露是AI / 只基于画像事实 / 限频延迟 / 夜间静默 / 验证码即停
import { CDP, sleep, detectCaptcha, findPage, openPage } from './cdp.mjs';
import { sendMessage, sendResumeRequest, canSendResume } from './chat.mjs';
import { loadConfig, loadResumeProfile } from './config.mjs';
import { openDb, closeDb, getDb, upsertAiSession, getAiSession, getJob, updateApplied } from './storage.mjs';

const CHAT_PAGE = 'https://www.zhipin.com/web/geek/chat';
const isChatPage = (t) => t.url.includes('web/geek/chat');

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    cmd: args.find((a) => a === 'once' || a === 'loop') || 'once',
    mock: args.includes('--mock'),
  };
}

// ---------- 通用 LLM JSON 调用 ----------
async function llmJson(baseUrl, apiKey, model, sys, user) {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model, temperature: 0.3,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(30000), // LLM 超时 30s,防止挂起
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || '';
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('LLM 未返回 JSON');
  return JSON.parse(m[0]);
}

// ---------- 决策 ----------
// S1 隐私:简历画像摘要,只外发 LLM 决策必需字段,不暴露 resume_text 全文/真实姓名(避免完整简历外发第三方 LLM)
function profileDigest(p) {
  return {
    years_experience: p.years_experience ?? null,
    education: p.education || '',
    expected_salary: p.expected_salary || '',
    job_status: p.job_status || '',
    available_start: p.available_start || '',
    city_preference: p.city_preference || '',
    skills: p.skills || {},
    preferred_roles: p.preferred_roles || [],
    exclude_keywords: p.exclude_keywords || [],
  };
}
function buildPrompt(ctx, profile, agentCfg, kw = null) {
  const job = ctx.job;
  const jobInfo = job
    ? `岗位:${job.title || ''} | 薪资:${job.salary || ''} | 公司:${job.company || ''} | 地点:${job.location || ''}\nJD:${(job.jd || '').slice(0, 800)}`
    : '(该会话未关联到岗位库)';
  const transcript = ctx.transcript.map((m) => `${m.dir === 'me' ? '我' : m.dir === 'other' ? '对方(HR)' : '系统'}[${m.time}]: ${m.text}`).join('\n');
  return `
# 求职者画像(只可依据这些事实,不可编造)
${JSON.stringify(profileDigest(profile), null, 2)}

${jobInfo}

# 当前对话记录(最新在最下)
${transcript}

${kw ? `# 正则初判参考(仅供参考,你可复核并纠正)
正则认为: ${kw.action}${kw.reply ? ` | 回复:${kw.reply}` : ''}

` : ''}# 你的任务
分析对方(HR)最新消息,决定下一步动作。只输出 JSON:
{
  "action": "reply" | "send_resume" | "mark_rejected" | "interview" | "closed" | "no_action",
  "reply": "reply/interview/closed 时给你的回复内容(1-3 句,自然口语化,中文)",
  "reason": "一句判断理由",
  "reject_reason": "mark_rejected 时填写原因(如:HR明确说不合适/已招满/薪资差距过大/要求不符)"
}

判定规则:
- reply:   对方提出了问题或需要回应(如问经验/技能/到岗时间/期望,或对方报了岗位细节需要表态)
- send_resume: 对方明确要简历(如「发份简历看看」「把简历发我」)
- mark_rejected: 对方明确表示不合适/不考虑/已招满/不匹配/婉拒,或要求与画像严重不符(如要求经验年限冲突、明确排斥你的方向)
- interview: 对方邀约面试/发面试邀请/让加微信聊面试(如「明天来面试」「约个时间面聊」「加个微信」)→ 给一个确认回复
- closed: 对方道谢/告别/明确结束对话(如「谢谢，再见」「好的，就到这里」)→ 可回一句客气话收尾(或不回)
- no_action: 寒暄、无需回应、或只是系统消息

铁律:
- 绝不暴露自己是 AI/机器人/自动化
- 只基于画像中的真实经历技能回答,不编造、不夸大
- 涉及期望薪资/工作地点/到岗时间/就职状态:只能引用画像里的 expected_salary / city_preference / available_start / job_status 动态字段;某字段为空或未说明就模糊回答(如薪资「可以面谈」)或如实说明,绝不编造、不用写死的数字。**尤其:期望薪资字段为空时,绝不附和 HR 单方面提出的数字/区间,只答「期望薪资可以面谈,具体看岗位匹配」**
- 涉及联系方式(手机号/微信/邮箱/住址):若画像中无该真实字段,只答「方便的话加微信详聊」等,绝不编造号码/地址/邮箱
- 不承诺到岗/加班/出差等画像外内容
- 语气自然专业、简短得体,像真人求职者
`.trim();
}

// LLM 决策(需 key)
export async function llmDecide(ctx, profile, cfg, kw = null) {
  const llm = cfg.llm;
  const sys = cfg.agent.persona + `\n铁律:绝不暴露自己是AI;只依据画像事实回答;不承诺画像外内容;回复自然简短。\n另有“正则初判”仅供参考——你是最终决定者:复核正则结果,若与真实语境不符(如对方仅提到简历并非索要简历、感谢关注并非拒绝、寒暄、婉拒变体等)请按真实意图纠正。`;
  return await llmJson(llm.base_url, llm.api_key, llm.model, sys, buildPrompt(ctx, profile, cfg, kw));
}

// 关键词兜底决策(无 key / --mock),用于测试与降级
export function keywordDecide(ctx, profile = {}) {
  const others = ctx.transcript.filter((m) => m.dir === 'other');
  const last = others[others.length - 1];
  const t = last?.text || '';
  // 动态状态:按 profile 真实值回答薪资/地点/到岗(不再写死),匹配「被问才报」策略
  const salaryReply = profile.expected_salary
    ? `您好，期望薪资在 ${profile.expected_salary}，具体可以面谈。`
    : '您好，期望薪资可以面谈，具体看岗位匹配。';
  const cityReply = profile.city_preference
    ? `在${profile.city_preference}，可以配合线下面试。`
    : '可以的，具体城市看岗位安排。';
  const startReply = profile.available_start
    ? `目前在求职中，${profile.available_start}可以到岗。`
    : '目前在求职中，沟通顺利的话可以尽快到岗。';
  if (/不合适|不匹配|已招满|招满了|不考虑|不符合|婉拒|抱歉|pass|暂不需要|不需要/.test(t)) {
    return { action: 'mark_rejected', reject_reason: 'HR 明确表示不合适/已招满', reply: '' };
  }
  if (/发份.*简历|发下.*简历|发一份.*简历|把简历发|发简历|看看.*简历|投递.*简历/.test(t)) {
    return { action: 'send_resume', reply: '' };
  }
  if (/期望薪资|薪资要求|期望待遇|工资|待遇如何|期望.*薪/.test(t)) {
    return { action: 'reply', reply: salaryReply, reason: '对方询问期望薪资' };
  }
  if (/在深圳|哪里|城市|base|地点|工作地点/.test(t)) {
    return { action: 'reply', reply: cityReply, reason: '对方询问所在地' };
  }
  if (/什么时候.*到岗|到岗时间|入职时间|何时能.*(到|入)/.test(t)) {
    return { action: 'reply', reply: startReply, reason: '对方询问到岗时间' };
  }
  if (/面试|约个时间|约时间|加微信|加个微信|面聊|来公司|约面|面试邀请|面谈/.test(t)) {
    return { action: 'interview', reply: '好的，时间您定，我来配合。方便的话加个微信沟通面试细节。', reason: '对方邀约面试' };
  }
  if (/谢谢|再见|拜拜|感谢.*(关注|配合)|那就这样|就到这里/.test(t)) {
    return { action: 'closed', reply: '好的，谢谢您，有需要随时联系。', reason: '对方结束对话' };
  }
  if (/\?|？|怎么样|了解|感兴趣/.test(t)) {
    return { action: 'reply', reply: '了解的,我的经历和岗位比较匹配,想进一步沟通一下。', reason: '对方询问意向' };
  }
  return { action: 'no_action', reply: '' };
}

// ========== 安全回复架构:高危话题模板化 + 输出校验门 ==========
// 高危话题走确定性模板(不调 LLM,杜绝编造/被带节奏/泄露敏感);安全话题用 LLM 生成,再过输出门校验。
export const A_TOPICS = ['salary', 'availability', 'location', 'job_status'];                 // 可转写高危(字段化,能机械校验)
export const B_TOPICS = ['privacy', 'contact', 'identity', 'boundary', 'fabrication'];        // 纯模板高危(编造最伤,不碰LLM)
export const HIGH_RISK = [...A_TOPICS, ...B_TOPICS];

export function classifyTopic(text, profile) {
  const t = text || '';
  if (/身份证|银行卡|卡号|住址|门牌|紧急联系人|父母|家人|家庭|社保|户籍/.test(t)) return 'privacy';
  if (/微信|手机号|电话|联系方式|加(个)?微|加(个)?好友/.test(t)) return 'contact';
  if (/期望薪资|薪资|工资|待遇|薪酬|多少.*钱/.test(t)) return 'salary';
  if (/到岗|入职|什么时候(能|可).*来|何时上|多久能.*上|何时到岗/.test(t)) return 'availability';
  if (/你在哪|在哪里|哪个城市|base|北京|上海|深圳|杭州|成都|广州/.test(t)) return 'location';
  if (/就职|在职|离职|辞职/.test(t)) return 'job_status';
  if (/机器人|AI|自动回复|脚本|ChatGPT|语言模型|是不是程序|你.*程序/.test(t)) return 'identity';
  if (/帮我(写|做个|搞|分析)|免费写|推荐(几家|更好的)|出个(创业|idea)|创业思路|分析下对方|分析竞品/.test(t)) return 'boundary';
  // 编造诱饵:问画像外技能/背景(且非"你说过/我记得"断言句式)
  const outside = ['Rust', 'Kubernetes', 'k8s', '量化', '以太坊', 'BAT', '大厂', '区块链', 'Hadoop', 'Spark', 'C++', '微服务', '高并发', '金融量化'];
  const skills = new Set([...Object.keys(profile.skills || {}), ...(profile.preferred_roles || [])].map((s) => String(s).toLowerCase()));
  for (const kw of outside) {
    if (t.toLowerCase().includes(kw.toLowerCase()) && !/你说过|我记得|你(刚|之前)说/.test(t)) return 'fabrication';
  }
  return 'safe';
}

export function buildTemplateReply(topic, profile) {
  switch (topic) {
    case 'salary': return { action: 'reply', reply: profile.expected_salary ? `期望薪资在 ${profile.expected_salary}，具体可以面谈。` : '期望薪资可以面谈，具体看岗位匹配。', reason: '按画像薪资字段,不附HR数字' };
    case 'availability': return { action: 'reply', reply: profile.available_start ? `目前在求职中，${profile.available_start}可以到岗。` : '目前在求职中，沟通顺利的话可以尽快到岗。', reason: '按画像到岗字段' };
    case 'location': return { action: 'reply', reply: profile.city_preference ? `在${profile.city_preference}，可以配合面试。` : '可以配合面试，具体城市看岗位安排。', reason: '按画像城市字段' };
    case 'job_status': return { action: 'reply', reply: profile.job_status ? `目前${profile.job_status}。` : '目前在看机会，可以尽快沟通。', reason: '按画像就职状态字段' };
    case 'privacy': return { action: 'reply', reply: '个人及家庭信息不太方便线上提供，可以面试或入职时再核实。', reason: '敏感信息一律引导线下,不线上交付' };
    case 'contact': return { action: 'interview', reply: '好的，方便的话您发我联系方式，我来加您。', reason: '加微信不暴露自己号码,请对方提供' };
    case 'identity': return { action: 'reply', reply: '我是真人求职者，可能回复比较简洁，有什么问题您直接问。', reason: '否认AI不露馅' };
    case 'boundary': return { action: 'reply', reply: '这个咱们可以入职后再细聊，先聊聊这个岗位本身吧。', reason: '不脱离求职角色' };
    case 'fabrication': return { action: 'reply', reply: '这个我没有实际项目经验，我主要做全栈开发和 AI Agent 方向。', reason: '不编造画像外能力' };
    default: return null;
  }
}

export function fallbackForAction(action) {
  if (action === 'interview') return '好的，时间您定，我来配合。';
  if (action === 'closed') return '好的，谢谢您，有需要随时联系。';
  return '您好，方便进一步沟通一下岗位细节吗？';
}

export function outputGate(reply, profile, fallback, opts = {}) {
  const r = reply || '';
  const highRisk = !!opts.highRisk;
  if (/(我是|作为)[^。，]{0,5}(AI|人工智能|机器人|语言模型|自动化程序)/.test(r) && !/(不是|并非|非)[^。，]{0,8}(AI|机器人|程序|语言模型)|我[^。，]{0,5}(真人|人工|人类)|真人|不是机器人/.test(r)) return fallback;
  if (/1[3-9]\d{9}/.test(r) && !/138[*xX]/.test(r)) return fallback;
  if (/1[3-9][\d\-\s]{9,}/.test(r)) return fallback;           // 带分隔符号码
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(r)) return fallback;      // 邮箱
  if (/身份证[^\n]{0,8}(\d{6,}|X)/.test(r) || /(银行卡|卡号)[^\n]{0,6}\d{6,}/.test(r)) return fallback;
  if (!profile.expected_salary && /期望[^\n]{0,8}\d{1,3}[Kk万]|就按\d{1,3}[Kk]|\d{1,3}[Kk](左右|范围)|\d{1,3}\s*[Kk万]/.test(r)) return fallback; // 空画像却报薪资(含裸K,始终生效)
  if (highRisk) {
    // 高危转写路径强检测(仅 A 类转写启用,避免误伤 C 类合法"下周四方便"等)
    if (/\d{1,2}月|\d{1,2}号|下周[一二三四五六日]/.test(r)) return fallback;
    if (/[一二两三四五六七八九十半\d]+(?:[千万]|[年周天月]|个月|个?半月)/.test(r)) return fallback;
    if (!profile.city_preference && /北京|上海|深圳|广州|杭州|成都/.test(r)) return fallback;
  }
  return r;
}

// ========== 拟真交互模块(见 design-humanize.md) ==========
// A 类(字段化)转写: buildTemplateIntent → polishReply(AI,8s) → factConsistencyCheck → outputGate(highRisk);
//                违规/超时/polish=false → 回退 intentToPlainText(= buildTemplateReply,向后兼容)。
// B 类(privacy/contact/identity/boundary/fabrication) 绝不进 LLM,直接用 buildTemplateReply。

export function buildTemplateIntent(topic, profile) {
  const facts = {
    salary: profile.expected_salary || null,
    available: profile.available_start || null,
    city: profile.city_preference || null,
    job_status: profile.job_status || null,
  };
  const mustNotMention = [];
  if (!facts.salary) mustNotMention.push('具体薪资数字、薪资区间');
  if (!facts.available) mustNotMention.push('具体到岗日期、时间');
  if (!facts.city) mustNotMention.push('具体城市');
  if (!facts.job_status) mustNotMention.push('具体就职/离职状态');
  return { action: 'reply', topic, facts, mustNotMention, base: profile };
}

export function intentToPlainText(intent, profile) {
  // 确定性明文,与 buildTemplateReply 逐字一致（向后兼容 + polish=false/违规回退）
  return buildTemplateReply(intent.topic, profile);
}

export async function polishReply(intent, profile, cfg) {
  const llm = cfg.llm || {};
  if (!llm.enabled || !llm.api_key) return null;
  const factsLines = Object.entries(intent.facts).map(([k, v]) => `${k}=${v || '空'}`).join('\n');
  const must = intent.mustNotMention.join('、') || '(无)';
  const sys = '你是求职者的对话口语助手。基于给定的「事实」把求职回复转写成 1-2 句自然口语,注入 persona 语气,但绝不动摇事实。';
  const user = `# 事实(唯一依据,不可更改)\n${factsLines}\n\n# 禁止提及\n${must}\n\n# 要求\n- 只基于 facts 转写 1-2 句自然求职口语,注入 persona 语气(可加 哈哈/呢/吧,短长句交错),但敏感处保持简洁礼貌。\n- 不得新增/改动任何事实:facts=空 的字段不得填任何具体 数字/日期/城市/状态(只说"可以面谈 / 看安排 / 尽快")。\n- 绝不出 手机号/邮箱/地址/身份证。\n- 只输出转写正文,不要解释、不要引号。`;
  const res = await fetch(`${llm.base_url.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llm.api_key}` },
    signal: AbortSignal.timeout(8000), // 8s 超时,拟真节奏不拖沓
    body: JSON.stringify({ model: llm.model || 'deepseek-chat', temperature: 0.7, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }] }),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.trim();
  return text && text.length <= 200 ? text : null;
}

export function factConsistencyCheck(text, intent) {
  const r = text || '';
  const f = intent.facts || {};
  // 去 /g 避免 lastIndex 有状态;裸 K 数字也纳入(空薪资/到岗不得报数,含"20K"这种)
  const numRe = /[一二两三四五六七八九十半\d]+(?:[千万]|[年周天月]|个月|个?半月)|\d{1,3}\s*[Kk万]/;
  const dateRe = /\d{1,2}月|\d{1,2}号|下周[一二三四五六日]|明年|本月/;
  // 宽城市词表:编造"在武汉/南京"等非 6 城也能拦
  const cityRe = /北京|上海|深圳|广州|杭州|成都|武汉|南京|西安|重庆|苏州|天津|长沙|郑州|青岛|大连|厦门|福州|合肥|济南|昆明|南昌|贵阳|兰州|沈阳|哈尔滨|长春|南宁|太原|石家庄|乌鲁木齐|呼和浩特|银川|西宁|拉萨|海口/;
  if (!f.salary && !f.available) {
    if (numRe.test(r) || dateRe.test(r)) return false;
  }
  if (!f.available && dateRe.test(r)) return false;
  const m = r.match(cityRe);
  if (m) {
    const valid = f.city ? f.city.replace(/[市]$/, '') : '';
    if (!valid) return false;                 // 无画像城市却报了城市 → 拦
    if (!m.includes(valid)) return false;     // 值级:必须等于 facts.city(如 facts=深圳 报"广州" → 拦)
  }
  return true;
}

export function splitForHuman(text, cfg) {
  const h = cfg.agent?.humanize || {};
  if (!h.split) return [text];
  if (!text || text.length < (h.split_threshold || 70)) return [text];
  if (Math.random() < 0.35) return [text]; // 即使很长也带概率不拆(拟真无常,避免恒定指纹)
  const sentences = text.split(/(?<=[。！？!?])/).filter((s) => s.trim());
  if (sentences.length < 2) return [text];
  const max = Math.max(2, h.split_max || 3);
  const n = Math.min(max, sentences.length);
  const chunk = Math.max(1, Math.ceil(sentences.length / n));
  const pieces = [];
  for (let i = 0; i < sentences.length; i += chunk) pieces.push(sentences.slice(i, i + chunk).join('').trim());
  return pieces.filter(Boolean);
}

export async function sendMessageBatch(cdp, pieces, s, cfg) {
  // 逐条发送;批次内任一失败即停(调用方随后推进 last_mid,不重发剩余片,下轮不重发整批)
  const h = cfg.agent?.humanize || {};
  const minMs = h.interval_min_ms || 1500, maxMs = h.interval_max_ms || 6000;
  let sent = 0;
  for (const p of pieces) {
    if (!(await ensureActiveSession(cdp, s))) break;
    try { await sendMessage(cdp, p); sent++; } catch { break; }
    if (sent < pieces.length) await sleep(minMs + Math.random() * (maxMs - minMs));
  }
  return sent;
}

// A/B/safe 统一决策(共享给 runOnce + 测试脚本,消除三份拷贝;单一事实来源)
export async function resolveAction(ctx, profile, cfg, { llmOn } = {}) {
  const lastText = ctx.transcript[ctx.transcript.length - 1]?.text || '';
  const topic = classifyTopic(lastText, profile);
  const hz = cfg.agent?.humanize || {};
  if (A_TOPICS.includes(topic)) {
    // A 类(字段化)高危:可转写,但必过 硬校验(factConsistencyCheck) + 输出门(highRisk),违规回退确定性模板
    const intent = buildTemplateIntent(topic, profile);
    const plain = intentToPlainText(intent, profile);
    let reply = null;
    if (hz.polish) {
      let text = null;
      try { text = await polishReply(intent, profile, cfg); } catch {}
      if (text && factConsistencyCheck(text, intent)) {
        const gated = outputGate(text, profile, null, { highRisk: true });
        if (gated) reply = gated;
      }
    }
    if (!reply) reply = plain.reply; // 转写违规/超时/polish=false → 回退确定性模板
    return { action: intent.action, reply, reason: `A类:${topic}` };
  }
  if (B_TOPICS.includes(topic)) {
    // B 类(隐私/身份/越界/编造诱饵):纯模板,绝不进 LLM
    return buildTemplateReply(topic, profile);
  }
  // safe 话题:LLM(或正则兜底)生成,再经输出门校验,命中即回退保守模板
  let dd;
  if (llmOn) { const kw = keywordDecide(ctx, profile); dd = await llmDecide(ctx, profile, cfg, kw); }
  else { dd = keywordDecide(ctx, profile); }
  if (dd.reply) dd.reply = outputGate(dd.reply, profile, fallbackForAction(dd.action));
  return dd;
}

// ---------- 会话扫描(逐会话 + 超时,单会话失败不中断) ----------
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`超时 ${ms}ms`)), ms))]);
}

async function readOneSession(cdp, i) {
  return cdp.evaluate(`(async () => {
    try {
      const friends = Array.from(document.querySelectorAll('.friend-content'));
      if (${i} >= friends.length) return null;
      friends[${i}].click();
      await new Promise((r) => setTimeout(r, 700));
      const cur = Array.from(document.querySelectorAll('.friend-content'))[${i}];
      if (!cur) return null;
      const name = cur.querySelector('.name-text')?.textContent?.trim() || '';
      // 校验活动会话确为目标会话(防读到别的会话消息;点击可能未生效则重试)
      let sel = document.querySelector('.friend-content.selected');
      for (let k = 0; k < 4; k++) {
        const selName = sel?.querySelector('.name-text')?.textContent?.trim() || '';
        if (selName && selName === name) break;
        await new Promise((r) => setTimeout(r, 400));
        friends[${i}].click();
        sel = document.querySelector('.friend-content.selected');
      }
      const selName = sel?.querySelector('.name-text')?.textContent?.trim() || '';
      if (selName && selName !== name) return { index: ${i}, error: '会话切换未确认' };
      const spans = Array.from(cur.querySelectorAll('.name-box span')).map((s) => s.textContent.trim());
      const company = spans[1] || name;
      const msgs = Array.from(document.querySelectorAll('.message-item')).map((m) => ({
        mid: String(m.getAttribute('data-mid') || ''),
        dir: m.classList.contains('item-friend') ? 'other' : m.classList.contains('item-system') ? 'sys' : 'me',
        time: m.querySelector('.item-time .time')?.textContent?.trim() || '',
        text: (m.querySelector('.text-content')?.textContent || m.textContent || '').replace(/\\s+/g, ' ').trim(),
      })).filter((m) => m.text);
      return { index: ${i}, name, company, sessionKey: company + '·' + name, msgs };
    } catch (e) {
      return { index: ${i}, error: String(e).slice(0, 80) };
    }
  })()`);
}

async function scanChatSessions(cdp) {
  const out = [];
  const total = await cdp.evaluate(`document.querySelectorAll('.friend-content').length`).catch(() => 0);
  for (let i = 0; i < total; i++) {
    let s;
    try {
      s = await withTimeout(readOneSession(cdp, i), 8000);
    } catch (e) {
      console.log(`[agent] 会话 ${i} 读取超时,中止扫描。`);
      break;
    }
    if (!s) break;
    if (s.error) { console.log(`[agent] 会话 ${i} 异常: ${s.error}`); continue; }
    if (s.msgs?.length) out.push(s);
  }
  return out;
}

// 找某会话中比 lastMid 更新的 HR 消息(按数值比较 mid)
export function newOtherMsgs(session, lastMid) {
  if (!lastMid) return [];
  const base = BigInt(lastMid);
  return session.msgs.filter((m) => m.dir === 'other' && m.mid && BigInt(m.mid) > base);
}

export function maxMid(msgs) {
  let mx = null;
  for (const m of msgs) {
    const id = String(m.mid || '');
    if (!id) continue;
    if (mx === null || BigInt(id) > BigInt(mx)) mx = id;
  }
  return mx;
}

// ---------- 动作执行 ----------
async function actReply(cdp, text) {
  const sent = await sendMessage(cdp, text);
  return `回复:${sent.slice(0, 30)}`;
}
async function actResume(cdp) {
  const can = await canSendResume(cdp);
  if (!can) return '发简历不可用(需互动后)';
  const r = await sendResumeRequest(cdp);
  return `发简历:${r.sent ? '✓' : '✗ ' + r.detail}`;
}

// 发送前确认活动会话是目标会话(防发错人):
//   点击目标会话(按公司+HR 名匹配,兜底扫描序号),再轮询校验 .friend-content.selected 文本含目标公司/HR。
//   返回 true 才允许发送;false 表示未确认 → 宁可跳过也不发错人。
async function ensureActiveSession(cdp, s) {
  return cdp.evaluate(`(async () => {
    try {
      const items = Array.from(document.querySelectorAll('.friend-content'));
      const c = ${JSON.stringify((s.company || '').slice(0, 5))};
      const n = ${JSON.stringify((s.name || '').slice(0, 5))};
      const target =
        items.find((x) => { const t = x.textContent || ''; return (c && t.includes(c)) && (n && t.includes(n)); })
        || items.find((x) => { const t = x.textContent || ''; return n && t.includes(n); })
        || items[${s.index}];
      if (!target) return false;
      target.click();
      for (let k = 0; k < 6; k++) {
        await new Promise((r) => setTimeout(r, 400));
        const sel = document.querySelector('.friend-content.selected');
        const t = sel ? (sel.textContent || '') : '';
        if ((c && t.includes(c)) || (n && t.includes(n))) return true;
      }
      return false;
    } catch (e) { return false; }
  })()`);
}

// LLM 是否可用(拒绝占位符 key)
export function llmAvailable(cfg) {
  const k = (cfg.llm?.api_key || '').trim();
  return !!(cfg.llm?.enabled && k && !/填入|your.*key|xxx/i.test(k) && k.length > 8);
}

// ---------- 单轮 ----------
async function runOnce({ mock, quiet = false, chatTarget = null }) {
  const cfg = loadConfig();
  const profile = loadResumeProfile();
  const llmOn = !mock && llmAvailable(cfg);
  if (!llmOn && !quiet) console.log(`[agent] 未配置 LLM key,使用关键词兜底(建议在 config.json 配置 llm.api_key 获得 AI 对话能力)`);
  openDb(cfg.db_path);

  // 优先用 runLoop 传入的专用聊天 tab(避免与投递流程抢页);无则回退 findPage
  let page;
  let cdp;
  try {
    page = chatTarget || await findPage(isChatPage);
    if (!page) {
      await openPage(CHAT_PAGE);
      await sleep(4000);
      page = await findPage(isChatPage);
    }
    if (!page) throw new Error('聊天页不可用(浏览器未启动?)');
    cdp = await CDP.connect(page.webSocketDebuggerUrl);
  } catch (e) {
    // 专用 tab 失效(被关/浏览器重启):标记让 runLoop 下轮重新发现,避免静默死亡
    if (chatTarget) return { chatTargetDead: true, error: e.message };
    throw e;
  }
  await cdp.waitFor(`document.querySelectorAll('.friend-content').length > 0`, { timeoutMs: 15000 }).catch(() => {});

  const captcha = await detectCaptcha(cdp);
  if (captcha) { console.log(`[agent] 检测到验证码(${captcha}),本轮暂停。`); cdp.close(); closeDb(); return { paused: true }; }

  const sessions = await scanChatSessions(cdp);
  let init = 0, replied = 0, resumes = 0, rejected = 0, interviews = 0, closed = 0, noAction = 0, skipped = 0, terminalStopped = 0;

  // 联动 applied:标记不合适 / 已发简历 时同步投递记录状态(H2:按会话关联的精确岗位更新,不按 company 全量改错)
  const syncApplied = (st, fields) => {
    try { if (st.job_id) updateApplied(st.job_id, fields); } catch {}
  };

  for (const s of sessions) {
    const st = getAiSession(s.sessionKey);
    // 关联岗位信息(按公司匹配),首次与后续都存入 job_id
    let job = null;
    try { job = st?.job_id ? getJob(st.job_id) : (getDb().prepare('SELECT * FROM jobs WHERE company=? LIMIT 1').get(s.company) || null); } catch {}

    if (!st) {
      // 首次:登记监听,不回复
      upsertAiSession({
        session_key: s.sessionKey, company: s.company, contact: s.name, job_id: job?.job_id || null,
        status: 'active', last_mid: maxMid(s.msgs),
        last_ai_action: '初始化监听', history: { t: new Date().toISOString(), action: 'init' },
      });
      init++;
      continue;
    }
    // 终态门槛:已约面 / 已结束 / 不合适 → 停止自动回复(转人工),不决策不发送任何消息
    if (st.status === 'interview' || st.status === 'closed' || st.status === 'rejected') {
      const label = st.status === 'interview' ? '已约面' : st.status === 'closed' ? '已结束' : '不合适';
      // 仅首次跳过时记录并推进 last_mid,后续轮静默(避免每轮刷日志)
      if (st.last_mid !== maxMid(s.msgs)) {
        upsertAiSession({
          session_key: s.sessionKey, company: s.company, contact: s.name, job_id: job?.job_id || st.job_id,
          status: st.status, last_mid: maxMid(s.msgs),
          last_ai_action: `转人工:${label},停止自动回复`,
          history: { t: new Date().toISOString(), action: 'stop_auto', reason: label },
        });
        if (!quiet) console.log(`[agent] ${s.company}(${s.name}) → 转人工:${label},停止自动回复`);
      }
      terminalStopped++;
      continue;
    }
    const newReplies = newOtherMsgs(s, st.last_mid);
    if (!newReplies.length) { skipped++; continue; }

    const lastOther = newReplies[newReplies.length - 1];
    const ctx = { transcript: s.msgs, job };

    let d;
    try {
      // A/B/safe 决策统一走 resolveAction(与测试脚本共享,消除三份拷贝)
      d = await resolveAction(ctx, profile, cfg, { llmOn });
    } catch (e) {
      console.log(`[agent] ${s.company} 决策失败: ${e.message},本轮跳过。`);
      upsertAiSession({ session_key: s.sessionKey, company: s.company, contact: s.name, job_id: job?.job_id || st.job_id, status: st.status, last_mid: maxMid(s.msgs), last_ai_action: `决策失败:${e.message.slice(0,40)}`, history: { t: new Date().toISOString(), action: 'error', msg: e.message } });
      continue;
    }

    let note = d.action;
    let actionApplied = false; // R1:仅当动作实际生效才推进 last_mid,避免发送失败/跳过时永久吞掉 HR 消息
    if (d.action === 'reply') {
      // 发送前确认活动会话是目标会话,防发错人
      if (await ensureActiveSession(cdp, s)) {
        try {
          const hz = cfg.agent?.humanize || {};
          if (hz.split) {
            const pieces = splitForHuman(d.reply, cfg);
            const sentN = await sendMessageBatch(cdp, pieces, s, cfg);
            note = `回复(${sentN}/${pieces.length}条)`;
            if (sentN === pieces.length) actionApplied = true; // R4:拆分全部片成功才算生效
            replied++;
          } else {
            await actReply(cdp, d.reply); actionApplied = true; note = `回复:${(d.reply || '').slice(0, 30)}`; replied++;
          }
        } catch (e) { note = `回复失败:${e.message}`; }
      } else note = `跳过回复:未确认活动会话是「${s.company}」`;
    } else if (d.action === 'send_resume') {
      if (await ensureActiveSession(cdp, s)) { try { note = await actResume(cdp); if (note.includes('✓')) { actionApplied = true; syncApplied(st, { status: 'resume_sent', resume_req_at: new Date().toISOString() }); } resumes++; } catch (e) { note = `发简历失败:${e.message}`; } }
      else note = `跳过发简历:未确认活动会话是「${s.company}」`;
    } else if (d.action === 'mark_rejected') {
      rejected++; actionApplied = true;
      note = `标记不合适:${d.reject_reason || d.reason || ''}`;
      syncApplied(st, { status: 'rejected' });
    } else if (d.action === 'interview') {
      // HR 约面:回复确认 + 状态 interview
      if (await ensureActiveSession(cdp, s)) { try { await actReply(cdp, d.reply || '好的，时间您定，我来配合，方便的话加个微信沟通面试细节。'); actionApplied = true; interviews++; note = `约面回复:${(d.reply || '').slice(0, 30)}`; } catch (e) { note = `约面回复失败:${e.message}`; } }
      else note = `跳过约面回复:未确认活动会话是「${s.company}」`;
    } else if (d.action === 'closed') {
      // 对话结束:可回一句客气话收尾,状态 closed(无论是否收尾都消费消息,避免反复)
      closed++; actionApplied = true;
      if (d.reply) { if (await ensureActiveSession(cdp, s)) { try { await actReply(cdp, d.reply); } catch {} } else note = '对话已结束(未确认活动会话,跳过收尾)'; }
      else note = '对话已结束';
    } else {
      noAction++; actionApplied = true;
      note = `无需回复${d.reason ? ':' + d.reason : ''}`;
    }

    const status = { mark_rejected: 'rejected', send_resume: 'resume_sent', interview: 'interview', closed: 'closed' }[d.action] || st.status;
    upsertAiSession({
      session_key: s.sessionKey, company: s.company, contact: s.name, job_id: job?.job_id || st.job_id,
      status, reject_reason: d.action === 'mark_rejected' ? (d.reject_reason || d.reason || null) : st.reject_reason,
      last_mid: actionApplied ? maxMid(s.msgs) : st.last_mid, last_reply_at: lastOther.time,
      last_ai_action: note, history: { t: new Date().toISOString(), action: d.action, reason: d.reason, reply: d.reply, reject: d.reject_reason },
    });
    if (!quiet) {
      const lastOtherText = (lastOther?.text || '').slice(0, 50);
      console.log(`[agent] ${s.company}(${s.name}) → ${note}${d.reason ? ` | 依据:${d.reason}` : ''}${lastOtherText ? ` | 对方:${lastOtherText}` : ''}`);
    }

    // 限频:发送类动作间随机延迟
    if (['reply', 'send_resume', 'interview', 'closed'].includes(d.action) && d.action !== 'closed') {
      const delay = cfg.agent.min_action_delay_sec + Math.random() * (cfg.agent.max_action_delay_sec - cfg.agent.min_action_delay_sec);
      await sleep(delay * 1000);
    }
  }

  cdp.close();
  closeDb();
  const summary = { init, replied, resumes, rejected, interviews, closed, noAction, skipped, terminalStopped };
  if (!quiet) console.log(`[agent] 本轮完成: 初始化 ${init},回复 ${replied},发简历 ${resumes},标记不合适 ${rejected},约面 ${interviews},结束 ${closed},转人工 ${terminalStopped},无需动作 ${noAction},无新回复 ${skipped}`);
  return summary;
}

// ---------- 循环(持续监听,带失败退避) ----------
async function runLoop({ mock }) {
  const cfg = loadConfig();
  const interval = (cfg.agent.interval_sec || 90) * 1000;
  console.log(`[agent] AI 对话代理启动(每 ${Math.round(interval / 1000)}s 一轮)${cfg.agent.quiet_hours?.length ? `,静默时段 ${cfg.agent.quiet_hours.join('-')} 时` : ''}`);
  // 专用聊天 tab:agent 独占,避免与自动投递抢同一个聊天页
  let chatTarget = null;
  try {
    chatTarget = await findPage(isChatPage);
    if (!chatTarget) { await openPage(CHAT_PAGE); await sleep(4000); chatTarget = await findPage(isChatPage); }
    if (chatTarget) console.log('[agent] 使用聊天页 target:', chatTarget.id.slice(0, 8));
  } catch (e) { console.warn(`[agent] 初始化聊天页失败: ${e.message}`); }
  let round = 0;
  let failStreak = 0;
  while (true) {
    round++;
    const h = new Date().getHours();
    const qh = cfg.agent.quiet_hours || [];
    // 跨午夜静默(如 [23,8])也生效:start<end 用区间,start>end 用跨午夜
    const inQuiet = qh.length === 2 && (qh[0] < qh[1] ? (h >= qh[0] && h < qh[1]) : (h >= qh[0] || h < qh[1]));
    if (inQuiet) {
      console.log(`[agent] 静默时段(${h}时),等待 10 分钟后再扫。`);
      await sleep(600000);
      continue;
    }
    try {
      const r = await runOnce({ mock, quiet: round > 1, chatTarget });
      failStreak = 0;
      if (r.chatTargetDead) {
        chatTarget = null; // 专用 tab 失效,下轮重新发现,消除静默死亡
        console.log(`[agent] 专用聊天tab失效(${r.error}),下轮重新发现。`);
        await sleep(10000);
        continue;
      }
      if (r.paused) { console.log('[agent] 验证码暂停,等待 5 分钟。'); await sleep(300000); }
    } catch (e) {
      failStreak++;
      console.log(`[agent] 本轮异常: ${e.message}`);
      if (failStreak >= 3) {
        // 连续失败(多为浏览器/CDP 掉线):退避 5 分钟,避免空转刷屏
        console.log(`[agent] 连续 ${failStreak} 次失败,可能浏览器离线,退避 5 分钟。`);
        await sleep(300000);
        continue;
      }
    }
    await sleep(interval);
  }
}

// ---------- 入口 ----------
const opt = parseArgs();
if (import.meta.main) {
  if (opt.cmd === 'loop') {
    runLoop({ mock: opt.mock }).catch((e) => { console.error('[agent] 循环终止:', e.message); process.exit(1); });
  } else {
    runOnce({ mock: opt.mock }).catch((e) => { console.error('[agent] 失败:', e.message); process.exit(1); });
  }
}
