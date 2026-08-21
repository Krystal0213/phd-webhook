import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * 飞书 LLM 分类服务 (V11, 8/21 22:08)
 *
 * 模型: 智谱 GLM-4-Flash
 * - 永久免费无限量
 * - 仅并发 5 限速
 * - 国内直连, OpenAI 兼容
 * - 注册: https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys
 * - Krystal 8/11 17:10 已配 ZHIPU_API_KEY=e967afc1...
 *
 * 5 类分类: 待办 / 情绪异常 / 套磁信 / 套磁回复 / 普通
 * 一次调用输出 JSON: { category, todo_content, ddl, advisor_name, outreach_number, emotion_severity, reply_signal }
 * 失败 fallback { category: '普通', 其他 null }, 不挡主流程
 * 10s AbortController 超时, 避免长尾 LLM 调用卡住 webhook 主流程
 */

interface ExtractionResult {
  category: string;
  todo_content: string | null;
  ddl: string | null;
  advisor_name: string | null;
  outreach_number: number | null;
  emotion_severity: string | null;
  reply_signal: string | null;
}

@Injectable()
export class FeishuLlmService {
  private readonly logger = new Logger(FeishuLlmService.name);

  private static readonly LLM_CATEGORIES: readonly string[] = ['待办', '情绪异常', '套磁信', '套磁回复', '普通'];

  private static readonly LLM_SYSTEM_PROMPT =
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

  constructor(private readonly configService: ConfigService) {}

  /**
   * 调智谱 GLM-4-Flash 一次完成分类 + 字段提取
   * 失败 fallback { category: '普通', 其他 null }, 不挡主流程
   */
  async extractAndClassify(text: string): Promise<ExtractionResult> {
    const fallback: ExtractionResult = {
      category: '普通',
      todo_content: null,
      ddl: null,
      advisor_name: null,
      outreach_number: null,
      emotion_severity: null,
      reply_signal: null,
    };

    const apiKey = this.configService.get<string>('ZHIPU_API_KEY');
    if (!apiKey) {
      this.logger.warn('ZHIPU_API_KEY 未配置, fallback 普通');
      return fallback;
    }
    if (!text || text.trim().length === 0) {
      return fallback;
    }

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
            { role: 'system', content: FeishuLlmService.LLM_SYSTEM_PROMPT },
            { role: 'user', content: text.slice(0, 2000) },
          ],
          temperature: 0,
          max_tokens: 300,
        }),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        this.logger.error(`extractAndClassify http ${resp.status} body=${errBody.slice(0, 200)}`);
        return fallback;
      }

      const data: any = await resp.json();
      const content = data?.choices?.[0]?.message?.content?.trim() || '';

      // 智谱偶尔包 ```json ... ```, 剥掉
      const jsonStr = content.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
      let parsed: any;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        this.logger.warn(`extractAndClassify invalid JSON: "${content.slice(0, 200)}", fallback 普通`);
        return fallback;
      }

      const category = FeishuLlmService.LLM_CATEGORIES.includes(parsed.category)
        ? parsed.category
        : '普通';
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
      this.logger.error(`extractAndClassify error: ${e?.message ?? e}, fallback 普通`);
      return fallback;
    } finally {
      clearTimeout(timeout);
    }
  }
}
