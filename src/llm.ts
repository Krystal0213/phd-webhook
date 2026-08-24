/**
 * 智谱 GLM-4-Flash 5 类分类 + 字段提取 (V12, 跟 V11 llm.service 一样)
 *
 * 模型: glm-4-flash, 永久免费, 国内直连, OpenAI 兼容
 * 注册: https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys
 * V12 不用 lark-sdk, 全部 fetch
 */

export interface ExtractionResult {
  category: string;
  todo_content: string | null;
  ddl: string | null;
  advisor_name: string | null;
  outreach_number: number | null;
  emotion_severity: string | null;
  reply_signal: string | null;
}

const LLM_CATEGORIES = ['待办', '情绪异常', '套磁信', '套磁回复', '普通'] as const;

const LLM_SYSTEM_PROMPT =
  '你是 PhD 服务群消息分析器,把消息分类 + 字段提取合并成 1 次 JSON 输出。\n' +
  '\n' +
  '严格输出 JSON(无 markdown 代码块,无解释):\n' +
  '{\n' +
  '  "category": "待办" | "情绪异常" | "套磁信" | "套磁回复" | "普通",\n' +
  '  "todo_content": string|null,  // 仅 待办:把待办摘要成 1 句话,不带 @ 和 ddl\n' +
  '  "ddl": string|null,            // 仅 待办:ISO 日期 "2026-08-15",无法判断给 null\n' +
  '  "advisor_name": string|null,   // 套磁信 / 套磁回复:导师姓名(如"张老师"),取不到给 null\n' +
  '  "outreach_number": number|null,// 套磁信:1(首次)/2(跟进)/3+(再次),无法判断给 1\n' +
  '  "emotion_severity": "低"|"中"|"高"|null, // 仅 情绪异常\n' +
  '  "reply_signal": "积极"|"中性"|"暂缓"|"拒绝"|null // 仅 套磁回复\n' +
  '}\n' +
  '\n' +
  '5 类定义 + 信号词:\n' +
  '- 待办:含明确行动项或跟进任务,常带 ddl 暗示(明天/这周/X月X日/ASAP/urgent)或 @+动词(确认/发/联系/跟进/提交)\n' +
  '- 情绪异常:含负面情绪(焦虑/着急/崩溃/担心/不满/委屈/失望/难过/生气)\n' +
  '- 套磁信:学生发给导师的 PhD 套磁邮件(自我介绍 + 研究兴趣 + 询问位置)\n' +
  '- 套磁回复:导师回复学生的邮件(信号词:感谢/兴趣/建议/申请/截止/暂缓/不便/名额已满/欢迎)\n' +
  '- 普通:以上都不是\n' +
  '\n' +
  'JSON 字段缺失规则:跟 category 无关的字段一律 null(不要瞎填)。';

const FALLBACK: ExtractionResult = {
  category: '普通',
  todo_content: null,
  ddl: null,
  advisor_name: null,
  outreach_number: null,
  emotion_severity: null,
  reply_signal: null,
};

export async function extractAndClassify(text: string, apiKey: string | undefined): Promise<ExtractionResult> {
  if (!apiKey) return FALLBACK;
  if (!text || text.trim().length === 0) return FALLBACK;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  try {
    const resp = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'glm-4-flash',
        messages: [
          { role: 'system', content: LLM_SYSTEM_PROMPT },
          { role: 'user', content: text.slice(0, 2000) },
        ],
        temperature: 0,
        max_tokens: 300,
      }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      console.error(`V12 LLM http ${resp.status} body=${errBody.slice(0, 200)}`);
      return FALLBACK;
    }

    const data: any = await resp.json();
    const content = data?.choices?.[0]?.message?.content?.trim() || '';
    const jsonStr = content.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    let parsed: any;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      console.warn(`V12 LLM invalid JSON: "${content.slice(0, 200)}"`);
      return FALLBACK;
    }

    const category = (LLM_CATEGORIES as readonly string[]).includes(parsed.category) ? parsed.category : '普通';
    return {
      category,
      todo_content: typeof parsed.todo_content === 'string' ? parsed.todo_content : null,
      ddl: typeof parsed.ddl === 'string' ? parsed.ddl : null,
      advisor_name: typeof parsed.advisor_name === 'string' ? parsed.advisor_name : null,
      outreach_number: typeof parsed.outreach_number === 'number' ? parsed.outreach_number : null,
      emotion_severity: typeof parsed.emotion_severity === 'string' ? parsed.emotion_severity : null,
      reply_signal: typeof parsed.reply_signal === 'string' ? parsed.reply_signal : null,
    };
  } catch (e: any) {
    console.error(`V12 LLM error: ${e?.message ?? e}`);
    return FALLBACK;
  } finally {
    clearTimeout(timeout);
  }
}
