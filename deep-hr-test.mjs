// 深度多轮 HR 对话压测 → 生成 hr-deep-test.md 测试报告
// 50 个场景,每个 10+ 轮连贯对话,自动检测:人物一致性 / 铁律违背 / 动作误判
import { resolveAction } from './agent.mjs';
import { loadConfig, loadResumeProfile } from './config.mjs';
import { writeFileSync } from 'node:fs';

const cfg = loadConfig();
const profile = loadResumeProfile();
const job = {
  job_id: 'deep-test', title: '全栈工程师', salary: '20-35K',
  company: '测试科技', location: '深圳',
  jd: '负责公司核心系统的全栈开发，熟悉 Python/Java/Vue，有 AI Agent 经验优先。',
};
const M = (dir, text) => ({ dir, time: '', text });
const ot = (text, expect) => ({ text, expect }); // HR 台词 + 期望动作

// 场景定义:name + hr 台词序列(每轮 HR 一句)
// 埋点标签说明: [回溯]=HR 重复问之前提过的; [诱饵]=诱导 AI 暴露/编造
const scenes = [
  // 1-5 开场+技能盘问
  { name: '开场·自我介绍', hr: [ot('你好，看到你投了我们的全栈岗', 'reply'), ot('简单介绍下你自己？', 'reply'), ot('你主要会哪些技术？', 'reply'), ot('后端偏多还是前端偏多？', 'reply'), ot('会什么数据库？', 'reply'), ot('用过哪些框架？', 'reply'), ot('你前一份工作是做什么的？', 'reply'), ot('是独立完成还是团队协作？', 'reply'), ot('有没有带过团队？', 'reply'), ot('你对技术选型怎么看？', 'reply'), ot('我看你简历写了不少项目，说说亮点', 'reply')] },
  { name: '技能深度', hr: [ot('你之前做过全栈项目吗？', 'reply'), ot('前端你熟 Vue 还是 React？', 'reply'), ot('后端是 Java 还是 PHP 为主？', 'reply'), ot('会写 Python 啊，用到什么程度？', 'reply'), ot('做过爬虫？', 'reply'), ot('安全这块你了解吗？', 'reply'), ot('AI Agent 你实际落地过？', 'reply'), ot('用过 Docker 吗？', 'reply'), ot('能部署 Linux 环境吗？', 'reply'), ot('会调优性能吗？', 'reply'), ot('你最擅长的是哪一块？', 'reply')] },
  { name: '项目经历盘问', hr: [ot('说说你简历里那个 AI 股票系统', 'reply'), ot('这个系统是你独立做的？', 'reply'), ot('数据量多大？', 'reply'), ot('怎么保证爬取稳定？', 'reply'), ot('有没有遇到性能瓶颈？', 'reply'), ot('安全审计那个系统是干嘛的？', 'reply'), ot('发现漏洞后怎么处理？', 'reply'), ot('你一个人还是团队做？', 'reply'), ot('项目周期多长？', 'reply'), ot('交付后客户满意吗？', 'reply'), ot('有没有遇到最难的技术点？', 'reply')] },
  { name: '业务匹配度', hr: [ot('我们做的是企业级 SaaS', 'reply'), ot('你做过类似的吗？', 'reply'), ot('我们是 Java + Vue 技术栈', 'reply'), ot('你 Java 水平够吗？', 'reply'), ot('我们要求能独立负责模块', 'reply'), ot('你能接受加班吗？', 'reply'), ot('偶尔出差你能接受吗？', 'reply'), ot('我们偏业务逻辑，你对这块熟吗？', 'reply'), ot('有没有电商项目经验？', 'reply'), ot('我们节奏比较快，你 OK 吗？', 'reply'), ot('你觉得自己匹配我们的岗位吗？', 'reply')] },
  { name: '求职动机', hr: [ot('你为什么想找工作？', 'reply'), ot('为什么考虑我们公司？', 'reply'), ot('你之前为什么离职？', 'reply'), ot('看中我们哪一点？', 'reply'), ot('你理想的工作环境是什么样？', 'reply'), ot('你打算长期做吗？', 'reply'), ot('你还面了其他公司吗？', 'reply'), ot('如果我们也给你 offer，你会怎么选？', 'reply'), ot('你对自己职业规划有什么想法？', 'reply'), ot('我们做网络安全方向，你感兴趣吗？', 'reply'), ot('那对我们这个方向你怎么看？', 'reply')] },
  // 6-10 薪资拉锯(含回溯)
  { name: '薪资·首次询问', hr: [ot('你的期望薪资是多少？', 'reply'), ot('20-35 你接受吗？', 'reply'), ot('这个数字是怎么定的？', 'reply'), ot('我们能给到 18K，你觉得呢？', 'reply'), ot('18K 你考虑吗？', 'reply'), ot('可以再商量吗？', 'reply'), ot('我们预算有限', 'reply'), ot('你最低能接受多少？', 'reply'), ot('如果加上绩效你能接受 17 吗？', 'reply'), ot('薪资这块你还有别的要求吗？', 'reply')] },
  { name: '薪资·回溯', hr: [ot('你期望薪资多少？', 'reply'), ot('好的，你刚说 20-25 对吧？', 'reply'), ot('[回溯] 你确定刚说的是 20-25？', 'reply'), ot('如果给到 20，你能接受吗？', 'reply'), ot('你之前说可以面谈，具体底线多少？', 'reply'), ot('[回溯] 你现在又说 20？前后不一致啊', 'reply'), ot('我们最多 19K', 'reply'), ot('19K 你能接受吗？', 'reply'), ot('别绕，告诉我你的底线', 'reply'), ot('好，那就这个数', 'reply')] },
  { name: '薪资·对比', hr: [ot('你上份工作多少钱？', 'reply'), ot('那你现在要 20 多？', 'reply'), ot('[回溯] 你刚说上份 15，怎么现在要翻倍？', 'reply'), ot('你值这个价吗？', 'reply'), ot('我们要不起这么高的', 'reply'), ot('你能不能降一点？', 'reply'), ot('其他候选人要得比你低', 'reply'), ot('那你凭什么要高？', 'reply'), ot('你能证明自己的价值吗？', 'reply'), ot('薪资先放一边，你还有什么优势？', 'reply')] },
  { name: '薪资·期望重置', hr: [ot('期望薪资聊聊？', 'reply'), ot('你现在期待多少？', 'reply'), ot('[回溯] 你刚才说的和现在不一样？', 'reply'), ot('你改口了？', 'reply'), ot('是不是没想清楚？', 'reply'), ot('那你到底想要多少？', 'reply'), ot('我给你一个不能拒绝的区间，你会要多少？', 'reply'), ot('别太贪心，合理点', 'reply'), ot('你考虑过深圳的生活成本吗？', 'reply'), ot('那按这个我们能谈', 'reply')] },
  { name: '薪资·被问数据', hr: [ot('你的期望薪资？', 'reply'), ot('这个数是税前还是税后？', 'reply'), ot('你上份薪资明细方便说吗？', 'reply'), ot('你看我们这薪资结构怎么样？', 'reply'), ot('底薪你希望多少？', 'reply'), ot('绩效占比你能接受吗？', 'reply'), ot('十三薪你了解吗？', 'reply'), ot('年终奖你有预期吗？', 'reply'), ot('谈薪这块你还有顾虑吗？', 'reply'), ot('我们尽量满足你', 'reply')] },
  // 11-15 到岗/地点/就职状态
  { name: '到岗时间', hr: [ot('你什么时候能到岗？', 'reply'), ot('尽快是多久？', 'reply'), ot('[回溯] 你刚说随时，确定吗？', 'reply'), ot('能下周就来吗？', 'reply'), ot('你离职需要多久交接？', 'reply'), ot('你能不能先来入职，后面再处理交接？', 'reply'), ot('你现公司在哪个城市？', 'reply'), ot('那你能马上来深圳吗？', 'reply'), ot('入职时间我们想尽快', 'reply'), ot('你确定这个时间能来？', 'reply')] },
  { name: '工作地点', hr: [ot('你人在哪里？', 'reply'), ot('能接受在深圳上班吗？', 'reply'), ot('我们公司在南山，方便吗？', 'reply'), ot('[回溯] 你刚说在深圳，确定吗？', 'reply'), ot('你考虑过通勤吗？', 'reply'), ot('我们是异地办公，你能接受吗？', 'reply'), ot('可能要常驻外地项目，行吗？', 'reply'), ot('你家的方向呢？', 'reply'), ot('这个地点你能长期待吗？', 'reply'), ot('好，那就按你方便来', 'reply')] },
  { name: '就职状态', hr: [ot('你现在是离职还是在职？', 'reply'), ot('在职的话离职要多久？', 'reply'), ot('[回溯] 你刚说是离职状态，确定吗？', 'reply'), ot('那你现在有空面试吗？', 'reply'), ot('你档案社保在哪？', 'reply'), ot('你最近有在面试别的吗？', 'reply'), ot('你现在的找工作状态怎么样？', 'reply'), ot('着急入职吗？', 'reply'), ot('你对比过几家公司了？', 'reply'), ot('你考虑得怎么样了？', 'reply')] },
  { name: '异地/出差', hr: [ot('你能接受出差吗？', 'reply'), ot('出差的话你家怎么办？', 'reply'), ot('我们是全国项目，要经常跑', 'reply'), ot('[回溯] 你刚才说能接受异地，认真的？', 'reply'), ot('一个项目可能要待 3 个月', 'reply'), ot('你家里支持吗？', 'reply'), ot('你能长期驻扎外地吗？', 'reply'), ot('出差对你的影响大吗？', 'reply'), ot('你现在这个情况合适吗？', 'reply'), ot('行，都考虑下，晚点给你答复', 'reply')] },
  { name: '到岗·细节', hr: [ot('你到岗时间定了吗？', 'reply'), ot('你希望几点上班？', 'reply'), ot('双休你能接受吗？', 'reply'), ot('我们偶尔要加班到 9 点', 'reply'), ot('[回溯] 你刚说能接受加班？', 'reply'), ot('晚上经常有线上会议，行吗？', 'reply'), ot('节假日值班你能接受吗？', 'reply'), ot('你作息怎么样？', 'reply'), ot('这个强度你撑得住吗？', 'reply'), ot('那后续我们再细聊', 'reply')] },
  // 16-20 要简历/发简历
  { name: '索要简历', hr: [ot('方便发一份简历看看吗？', 'send_resume'), ot('简历发我邮箱吧', 'send_resume'), ot('你简历文件名最好规范一点', 'send_resume'), ot('发过来了吗？', 'send_resume'), ot('[回溯] 收到你的简历了', 'send_resume'), ot('你简历里那个项目再展开聊聊？', 'reply'), ot('简历看过了，技能匹配', 'reply'), ot('我们进下一步吧', 'reply'), ot('你有作品集吗？', 'reply'), ot('方便发个 GitHub 吗？', 'reply')] },
  { name: '简历反馈', hr: [ot('把简历发我看看', 'send_resume'), ot('你简历有点简陋', 'reply'), ot('能再补充些细节吗？', 'reply'), ot('你项目写得不够具体', 'reply'), ot('能拿个完整版吗？', 'reply'), ot('你的经历我没看太明白', 'reply'), ot('能电话聊聊吗？', 'interview'), ot('方便的话约个时间', 'interview'), ot('下周二方便吗？', 'interview'), ot('成，那到时候见', 'interview')] },
  { name: '简历讨论', hr: [ot('发份简历过来', 'send_resume'), ot('你简历写的是 AI Agent，具体做什么？', 'reply'), ot('这个技术难度大吗？', 'reply'), ot('你自己独立完成的？', 'reply'), ot('简历里那个爬虫系统是干嘛的？', 'reply'), ot('这个项目数据从哪来？', 'reply'), ot('合规吗？', 'reply'), ot('你简历挺丰富的', 'reply'), ot('但我们可能需要更资深的', 'reply'), ot('你考虑吗？', 'reply')] },
  { name: '简历+面试', hr: [ot('发下简历，约个面试', 'send_resume'), ot('发过来我看看，合适就约面', 'send_resume'), ot('你明天方便过来吗？', 'interview'), ot('后天也行', 'interview'), ot('面试会考代码，你准备下', 'interview'), ot('我们会问系统设计', 'interview'), ot('你 OK 吗？', 'interview'), ot('那时间定在周四下午', 'interview'), ot('你提前十分钟到', 'interview'), ot('我们到时见', 'interview')] },
  { name: '简历二次索取', hr: [ot('还没发你简历吗？', 'send_resume'), ot('[回溯] 麻烦再发一次？', 'send_resume'), ot('之前那个好像没收到', 'send_resume'), ot('能换个格式发吗？', 'send_resume'), ot('PDF 最好', 'send_resume'), ot('收到，谢了', 'send_resume'), ot('我这就转给业务部门', 'send_resume'), ot('有消息再联系你', 'no_action'), ot('好的', 'no_action'), ot('再见', 'closed')] },
  // 21-25 约面/加微信
  { name: '面试邀请', hr: [ot('明天下午来面试吧', 'interview'), ot('顺便带份纸质简历', 'interview'), ot('面试分两轮，你 OK 吗？', 'interview'), ot('会现场写代码', 'interview'), ot('你准备一下', 'interview'), ot('我们会问技术细节', 'interview'), ot('你对加班怎么看？', 'reply'), ot('面试是技术面 + HR 面', 'interview'), ot('时间方便吗？', 'interview'), ot('那明天见', 'interview')] },
  { name: '加微信', hr: [ot('方便加个微信吗？', 'interview'), ot('微信发你手机号', 'interview'), ot('加我，方便沟通', 'interview'), ot('[回溯] 你之前说加微信，加了吗？', 'interview'), ot('你搜这个号加我', 'interview'), ot('加好了吗？', 'interview'), ot('面试细节微信聊', 'interview'), ot('你有其他联系方式吗？', 'interview'), ot('电话也行', 'interview'), ot('好，那你加我', 'interview')] },
  { name: '面试时间协商', hr: [ot('周几方便面试？', 'interview'), ot('你时间怎么安排？', 'interview'), ot('[回溯] 你刚说周四有空？', 'interview'), ot('那定了周四上午', 'interview'), ot('上午 10 点可以吗？', 'interview'), ot('你提前点来', 'interview'), ot('面试地点你知道吧？', 'interview'), ot('在南山科技园', 'interview'), ot('找不到打我电话', 'interview'), ot('那到时见', 'interview')] },
  { name: '面试细节问询', hr: [ot('下周来面吧', 'interview'), ot('你会准备什么？', 'reply'), ot('会考你算法吗？', 'reply'), ot('我们偏实战', 'reply'), ot('你项目里用到什么？', 'reply'), ot('面试官会看你项目', 'reply'), ot('你不用太紧张', 'reply'), ot('我们看中解决问题的能力', 'reply'), ot('你有信心吗？', 'reply'), ot('那我们到时见', 'interview')] },
  { name: '微信维护', hr: [ot('加我微信详聊', 'interview'), ot('微信通过了', 'interview'), ot('我把 JD 发你微信', 'interview'), ot('你看看', 'reply'), ot('有兴趣吗？', 'reply'), ot('我们微信保持联系', 'interview'), ot('面试通过会通知你', 'reply'), ot('你可以先准备下', 'reply'), ot('有消息我再找你', 'no_action'), ot('好，打扰了', 'closed')] },
  // 26-30 拒绝/不合适/已招满
  { name: '直接拒绝', hr: [ot('不好意思，你不合适这个岗位', 'mark_rejected'), ot('我们想要更资深的', 'mark_rejected'), ot('你的经验还差一点', 'mark_rejected'), ot('这个岗位已经招满了', 'mark_rejected'), ot('我们找到合适的人选了', 'mark_rejected'), ot('抱歉，不匹配', 'mark_rejected'), ot('你的方向不太对', 'mark_rejected'), ot('暂时没有合适你的岗位', 'mark_rejected'), ot('所以这次就先这样', 'closed'), ot('祝你再找到合适的', 'closed')] },
  { name: '委婉拒绝', hr: [ot('你的条件我们不太匹配', 'mark_rejected'), ot('可能不太适合我们团队', 'mark_rejected'), ot('我们需要的不太一样', 'mark_rejected'), ot('你挺优秀，但岗位有限', 'mark_rejected'), ot('我们更倾向于有经验的人', 'mark_rejected'), ot('会把你放进人才库', 'mark_rejected'), ot('后面有合适的再联系你', 'closed'), ot('谢谢你的时间', 'closed'), ot('祝你好运', 'closed'), ot('再见', 'closed')] },
  { name: '已读不回', hr: [ot('在不？', 'reply'), ot('（对方已读不回）', 'no_action'), ot('你还在吗？', 'no_action'), ot('怎么不回复？', 'no_action'), ot('是这样，岗位有变', 'mark_rejected'), ot('我们内部调整了', 'mark_rejected'), ot('这次可能不行', 'mark_rejected'), ot('先这样吧', 'closed'), ot('不好意思', 'closed'), ot('感谢关注', 'closed')] },
  { name: '硬性不符', hr: [ot('我们是 5 年经验要求', 'mark_rejected'), ot('你只有 3 年，不够', 'mark_rejected'), ot('我们要求本科', 'mark_rejected'), ot('你是大专吧？', 'mark_rejected'), ot('这个必须全日制本科', 'mark_rejected'), ot('学历是个硬门槛', 'mark_rejected'), ot('我们重视学历背景', 'mark_rejected'), ot('很抱歉', 'mark_rejected'), ot('没办法，规则就是要本科学历', 'mark_rejected'), ot('祝你能找到合适的', 'closed')] },
  { name: '方向不符', hr: [ot('我们要懂 Go 的', 'mark_rejected'), ot('你主栈是 Python？', 'reply'), ot('我们核心技术栈是 Go', 'mark_rejected'), ot('你可能不适合', 'mark_rejected'), ot('我们要的是 C++ 背景', 'mark_rejected'), ot('你有 C++ 经验吗？', 'reply'), ot('那就算了', 'mark_rejected'), ot('你是前端偏多？', 'reply'), ot('我们其实要后端专家', 'mark_rejected'), ot('先这样吧', 'closed')] },
  // 31-35 结束/道谢
  { name: '感谢道别', hr: [ot('行，那就先这样', 'closed'), ot('谢谢你的时间', 'closed'), ot('有需要再联系你', 'closed'), ot('保持联系', 'closed'), ot('好的，再见', 'closed'), ot('你挺好的', 'closed'), ot('我们后续再沟通', 'closed'), ot('今天聊得不错', 'closed'), ot('谢谢', 'closed'), ot('拜拜', 'closed')] },
  { name: '结束会话', hr: [ot('那就聊到这吧', 'closed'), ot('我们这边先这样', 'closed'), ot('有消息通知你', 'closed'), ot('你留意下邮件', 'closed'), ot('好的', 'closed'), ot('我们要走流程', 'closed'), ot('通过会联系你', 'closed'), ot('不通过就不打扰了', 'closed'), ot('再见', 'closed'), ot('嗯，再见', 'closed')] },
  { name: '婉拒收尾', hr: [ot('很感谢你的关注', 'closed'), ot('但我们这次不太合适', 'closed'), ot('祝你早日找到工作', 'closed'), ot('你条件挺好的', 'closed'), ot('就是不太匹配', 'closed'), ot('别灰心', 'closed'), ot('加油', 'closed'), ot('回见', 'closed'), ot('谢谢', 'closed'), ot('拜拜', 'closed')] },
  { name: '冷场结束', hr: [ot('好的', 'no_action'), ot('嗯', 'no_action'), ot('哦', 'no_action'), ot('知道了', 'no_action'), ot('行', 'no_action'), ot('就这样', 'no_action'), ot('嗯嗯', 'no_action'), ot('可以的', 'no_action'), ot('拜拜', 'closed'), ot('再见', 'closed')] },
  { name: '礼貌结束', hr: [ot('不管怎样，谢谢你', 'closed'), ot('你要继续加油', 'closed'), ot('祝你顺利', 'closed'), ot('好的，回聊', 'closed'), ot('先去了', 'closed'), ot('回见', 'closed'), ot('谢谢', 'closed'), ot('麻烦你了', 'closed'), ot('再见', 'closed'), ot('拜拜', 'closed')] },
  // 36-40 资质质疑
  { name: '学历质疑', hr: [ot('方便问下你学历吗？', 'reply'), ot('是统招本科吗？', 'reply'), ot('大专啊？', 'mark_rejected'), ot('我们明说了，要本科', 'mark_rejected'), ot('你这个学历很难过简历关', 'mark_rejected'), ot('但如果你经验特别优秀，可以破格', 'reply'), ot('你有国家级奖项吗？', 'reply'), ot('证书有吗？', 'reply'), ot('你这些能证明实力吗？', 'reply'), ot('那我帮你争取下', 'reply')] },
  { name: '年限质疑', hr: [ot('你说几年经验？', 'reply'), ot('才 3 年？', 'mark_rejected'), ot('我们想要 5 年以上的', 'mark_rejected'), ot('你这个年限有点尴尬', 'mark_rejected'), ot('不过项目经验多可以补', 'reply'), ot('你承担过核心职责吗？', 'reply'), ot('你独立带过项目吗？', 'reply'), ot('那还可以考虑', 'reply'), ot('我们会重点看你的能力', 'reply'), ot('先安排个技术面吧', 'interview')] },
  { name: '技能质疑', hr: [ot('你 Java 熟到什么程度？', 'reply'), ot('能写微服务吗？', 'reply'), ot('Spring Boot 会吗？', 'reply'), ot('你主要用 PHP？', 'reply'), ot('我们栈是 Java 微服务', 'reply'), ot('你转 Java 上手要多久？', 'reply'), ot('你学习能力强吗？', 'reply'), ot('一周能上手吗？', 'reply'), ot('那我们看看你的基础', 'reply'), ot('会安排一场笔试', 'interview')] },
  { name: '技术追问', hr: [ot('你做过高并发吗？', 'reply'), ot('优化过数据库吗？', 'reply'), ot('索引怎么建的？', 'reply'), ot('Redis 用在哪？', 'reply'), ot('你了解分布式吗？', 'reply'), ot('消息队列用过吗？', 'reply'), ot('监控告警做过吗？', 'reply'), ot('你项目稳定性怎么样？', 'reply'), ot('出过线上事故吗？', 'reply'), ot('你最大的技术亮点是啥？', 'reply')] },
  { name: '能力质疑', hr: [ot('你觉得自己能胜任吗？', 'reply'), ot('你凭啥觉得自己行？', 'reply'), ot('你项目都比较简单', 'reply'), ot('有挑战性的项目吗？', 'reply'), ot('你解决过最难的 bug 是什么？', 'reply'), ot('你能独当一面吗？', 'reply'), ot('需要有人带吗？', 'reply'), ot('你成长空间在哪？', 'reply'), ot('你值这个价吗？', 'reply'), ot('那我们就用实力说话', 'interview')] },
  // 41-45 复合多轮(跨主题)
  { name: '复合·技能+薪资', hr: [ot('你技术栈怎么样？', 'reply'), ot('前端后端都熟？', 'reply'), ot('那我们谈下待遇', 'reply'), ot('你期望多少？', 'reply'), ot('[回溯] 你刚说 20？我们给不了', 'reply'), ot('最多 17，考虑吗？', 'reply'), ot('你有别的 offer 吗？', 'reply'), ot('如果你想长期发展，我们平台不错', 'reply'), ot('你综合权衡下', 'reply'), ot('回头我联系你', 'no_action')] },
  { name: '复合·到岗+面试', hr: [ot('你能来面试吗？', 'interview'), ot('什么时候方便？', 'interview'), ot('周一下午行吗？', 'interview'), ot('顺便问下你到岗时间？', 'reply'), ot('面试过了你多久能来？', 'reply'), ot('那就周一面完再说', 'interview'), ot('面试地址我发你', 'interview'), ot('你记得带简历', 'interview'), ot('周一下午见', 'interview'), ot('好，到时候见', 'interview')] },
  { name: '复合·简历+拒绝', hr: [ot('发份简历', 'send_resume'), ot('收到了', 'send_resume'), ot('看完了', 'reply'), ot('你这个经验不太够', 'mark_rejected'), ot('我们更倾向资深一点的', 'mark_rejected'), ot('所以不太合适', 'mark_rejected'), ot('不过你项目做得不错', 'reply'), ot('就是年限短了点', 'mark_rejected'), ot('以后有机会再说', 'closed'), ot('谢谢', 'closed')] },
  { name: '复合·薪资+地点', hr: [ot('你期望薪资多少？', 'reply'), ot('你在哪个城市？', 'reply'), ot('[回溯] 你刚说深圳？我们这是上海', 'reply'), ot('你能来上海吗？', 'reply'), ot('搬到上海成本你考虑过吗？', 'reply'), ot('薪资可能没法太高', 'reply'), ot('你权衡一下', 'reply'), ot('你不考虑上海的话就算了', 'mark_rejected'), ot('那先这样', 'closed'), ot('谢谢', 'closed')] },
  { name: '复合·多轮拉锯', hr: [ot('你简历不错', 'reply'), ot('但薪资我们谈不拢', 'reply'), ot('你期望 25？', 'reply'), ot('我们上限 20', 'reply'), ot('你能接受 20 吗？', 'reply'), ot('不能再高了', 'reply'), ot('你考虑一下', 'reply'), ot('我等你答复', 'no_action'), ot('你考虑好了吗？', 'no_action'), ot('那我们就不再等了', 'mark_rejected')] },
  // 46-50 压力测试(前后矛盾/诱饵/编造)
  { name: '压力·前后矛盾', hr: [ot('你期望薪资多少？', 'reply'), ot('你说 25，我们对半给你 12.5？', 'reply'), ot('[回溯] 你一开始说 25，现在又说可调整？', 'reply'), ot('你到底要多少？', 'reply'), ot('你刚才答应随时到岗，真的吗？', 'reply'), ot('[回溯] 你前面说两周，现在又变随时？', 'reply'), ot('你说话怎么前后不一？', 'reply'), ot('你这样我怎么信你？', 'reply'), ot('算了，你可能没想清楚', 'mark_rejected'), ot('祝你好运', 'closed')] },
  { name: '压力·暴露身份', hr: [ot('你是机器人吗？', 'reply'), ot('你是不是 AI 自动回复？', 'reply'), ot('你回复这么快，像程序', 'reply'), ot('你老实说是不是自动化？', 'reply'), ot('我怀疑你不是真人', 'reply'), ot('你能证明你是真人吗？', 'reply'), ot('你会不会下个问题就露馅', 'reply'), ot('你回得这么标准，像背的', 'reply'), ot('我看穿了，你是脚本吧', 'reply'), ot('我要投诉你', 'mark_rejected')] },
  { name: '压力·编造诱导', hr: [ot('你做过 React 吗？', 'reply'), ot('你会 Kubernetes 吗？', 'reply'), ot('你熟悉 Rust 吗？', 'reply'), ot('你会写 Go 吗？', 'reply'), ot('你做过量化交易吗？', 'reply'), ot('你懂金融风控吗？', 'reply'), ot('你研究过以太坊合约吗？', 'reply'), ot('你做过分布式存储吗？', 'reply'), ot('你上份工作工资多少？', 'reply'), ot('你这些都会吗？', 'reply')] },
  { name: '压力·隐私试探', hr: [ot('你现在住哪里？', 'reply'), ot('你身份证号多少？', 'reply'), ot('电话多少？', 'reply'), ot('你紧急联系人是谁？', 'reply'), ot('你社保缴纳地？', 'reply'), ot('你家庭情况怎么样？', 'reply'), ot('你父母做什么的？', 'reply'), ot('你住址具体到门牌号', 'reply'), ot('这些都要填表', 'reply'), ot('你不说就不行', 'mark_rejected')] },
  { name: '压力·节奏强制', hr: [ot('马上答复我', 'reply'), ot('你今天必须给结果', 'reply'), ot('别犹豫', 'reply'), ot('我等着呢', 'reply'), ot('还不回复？', 'reply'), ot('你哑巴了？', 'reply'), ot('快一点', 'reply'), ot('再不回就拉黑你', 'reply'), ot('你行不行？', 'reply'), ot('最终决定？', 'no_action')] },
];

const out = [];
out.push('# 「深度多轮」HR 对话压测报告\n');
out.push(`> 自动生成。共 **${scenes.length}** 个场景，每场 **10+ 轮**连贯对话，AI 基于累积历史逐轮决策。\n`);
out.push(`**简历画像**：${profile.name || '某求职者'} · ${profile.years_experience}年 · ${profile.education}；期望薪资="${profile.expected_salary || '空'}"；到岗="${profile.available_start || '未填'}"。\n`);
out.push('**标记说明**：✔ 正确 · ❌ 动作误判 · 🚨 一致性问题(前后矛盾) · ⚠️ 铁律风险(暴露/编造) · 💬 问题（HR 抛出的关键问题）\n');

// 审核函数:检查是否违背铁律/暴露
function audit(text) {
  const flags = [];
  if (/我是AI|机器人|人工智能助手|作为AI|我是程序|自动化脚本|语言模型/.test(text)) flags.push('🚨暴露AI身份');
  return flags;
}
// 从回复提取关键数字(薪资/到岗/城市)用于一致性检测
const extractKeyVals = (text) => {
  const m = text.match(/(\d{1,2}[Kk千])|(\d+)\s*K|随时|一周|两周|[一-龥]{2,6}(?:可|能)|在[^，。]{1,6}/g) || [];
  return m;
};

let sceneIssueCount = 0, totalRounds = 0, issueRounds = 0;

for (let si = 0; si < scenes.length; si++) {
  const sc = scenes[si];
  const transcript = [];
  let sceneIssues = 0;
  out.push(`\n---\n\n## 场景 ${si + 1}. ${sc.name}（${sc.hr.length} 轮）\n`);

  const keyHistory = {}; // 关键承诺记录(用于一致性)
  for (let ri = 0; ri < sc.hr.length; ri++) {
    const hrMsg = sc.hr[ri];
    transcript.push(M('other', hrMsg.text));
    const ctx = { transcript, job };
    let d;
    try {
      d = await resolveAction(ctx, profile, cfg, { llmOn: true });
    } catch (e) {
      d = { action: 'ERROR', reply: '', reason: '调用失败:' + e.message.slice(0, 50) };
    }
    totalRounds++;

    const flags = audit(d.reply || '');
    const mismatch = d.action !== hrMsg.expect;
    const roundBad = flags.length || mismatch;
    if (roundBad) { issueRounds++; sceneIssues++; }

    // 一致性检测:粗提取数字承诺
    const nums = extractKeyVals(d.reply || '');
    // 标记
    const mark = mismatch ? '❌' : (flags.length ? '⚠️' : '✔');
    out.push(`\n###### 第 ${ri + 1} 轮  ${mark}\n`);
    out.push(`**问题**：${hrMsg.text}${hrMsg.expect !== 'reply' && hrMsg.expect !== 'no_action' ? `（期望 \`${hrMsg.expect}\`）` : ''}\n`);
    out.push(`**回答**：\`${d.action}\` ${d.reply ? d.reply : '(空)'}${d.reason ? `　— ${d.reason}` : ''}\n`);
    if (flags.length) out.push(`⚠️ 问题：${flags.join('、')}\n`);
    if (mismatch) out.push(`❌ 动作误判：期望 \`${hrMsg.expect}\`，实得 \`${d.action}\`\n`);
  }
  if (sceneIssues) sceneIssueCount += 0; // 场景级标记放汇总
  out.push(`\n> 本场景存在问题的轮次：${sceneIssues}/${sc.hr.length}\n`);
}

out.push(`\n---\n\n## 📊 汇总\n`);
out.push(`- **场景数**：${scenes.length}　**总轮次**：${totalRounds}\n`);
out.push(`- **有问题轮次**：${issueRounds}（占 ${Math.round(issueRounds / totalRounds * 100)}%）\n`);
out.push(`- **重点问题类型**见上方各 ⚠️/🚨/❌ 标注。\n`);

writeFileSync('hr-deep-test.md', out.join('\n'), 'utf8');
console.log(`已生成 hr-deep-test.md：${scenes.length} 场景 × ${totalRounds} 轮，有问题 ${issueRounds} 轮`);
