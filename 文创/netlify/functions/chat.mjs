/* ============================================================
 * 文创智能顾问 —— 大模型中转云函数（Netlify Functions v2）
 *
 * 作用：把浏览器的对话请求安全地转发给大模型 API。
 *   - API 密钥只存在服务端环境变量，绝不下发到浏览器；
 *   - 同时解决浏览器直连大模型的跨域(CORS)限制；
 *   - 默认使用流式(SSE)返回，回答逐字出现。
 *
 * 需要在 Netlify 后台设置的环境变量：
 *   LLM_API_KEY            必填，大模型 API Key（如 DeepSeek 的 sk-...）
 *   LLM_BASE_URL           选填，默认 https://api.deepseek.com（OpenAI 兼容）
 *   LLM_MODEL              选填，默认 deepseek-v4-flash
 *   LLM_MAX_CALLS_PER_DAY  选填，单 IP 每日调用上限，默认 300
 *
 * 换用其它国内模型时只改环境变量即可（均为 OpenAI 兼容接口）：
 *   智谱GLM:  LLM_BASE_URL=https://open.bigmodel.cn/api/paas/v4   LLM_MODEL=glm-4
 *   通义千问: LLM_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1  LLM_MODEL=qwen-plus
 *   Kimi:     LLM_BASE_URL=https://api.moonshot.cn/v1            LLM_MODEL=kimi-k2.6
 * ============================================================ */

const DEFAULT_BASE = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-v4-flash";

// 简易内存频控（best-effort：函数冷启动会重置，仅作软性防刷）
const hits = new Map();
function rateLimited(ip, max) {
  const day = new Date().toISOString().slice(0, 10);
  const key = ip + "|" + day;
  const n = (hits.get(key) || 0) + 1;
  hits.set(key, n);
  if (hits.size > 5000) {
    for (const k of hits.keys()) { if (!k.endsWith(day)) hits.delete(k); }
  }
  return n > max;
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" }
  });
}

export default async (req) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
  };

  if (req.method === "OPTIONS") return new Response("", { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, cors);

  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey) {
    return json({ error: "服务端未配置 LLM_API_KEY。请在 Netlify → Site settings → Environment variables 中添加后重新部署。" }, 500, cors);
  }

  const baseUrl = (process.env.LLM_BASE_URL || DEFAULT_BASE).replace(/\/+$/, "");
  const model = process.env.LLM_MODEL || DEFAULT_MODEL;
  const maxPerDay = parseInt(process.env.LLM_MAX_CALLS_PER_DAY || "300", 10);

  const ip = req.headers.get("x-nf-client-connection-ip")
    || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim()
    || "unknown";
  if (rateLimited(ip, maxPerDay)) {
    return json({ error: "今日 AI 咨询次数已达上限，请明天再试（或在环境变量中调高 LLM_MAX_CALLS_PER_DAY）。" }, 429, cors);
  }

  let payload;
  try { payload = await req.json(); } catch (e) { return json({ error: "请求体解析失败。" }, 400, cors); }

  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (!messages.length) return json({ error: "缺少 messages。" }, 400, cors);
  const stream = payload.stream !== false; // 默认流式

  const upstreamBody = {
    model,
    messages,
    temperature: typeof payload.temperature === "number" ? payload.temperature : 0.4,
    max_tokens: typeof payload.max_tokens === "number" ? payload.max_tokens : 1600,
    stream
  };

  let upstream;
  try {
    upstream = await fetch(baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
      body: JSON.stringify(upstreamBody)
    });
  } catch (e) {
    return json({ error: "无法连接大模型服务：" + (e && e.message ? e.message : String(e)) }, 502, cors);
  }

  if (!upstream.ok) {
    const txt = await upstream.text().catch(() => "");
    return json({ error: "大模型返回错误(" + upstream.status + ")：" + txt.slice(0, 600) }, upstream.status, cors);
  }

  if (stream) {
    return new Response(upstream.body, {
      status: 200,
      headers: { ...cors, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" }
    });
  }
  const data = await upstream.json().catch(() => ({ error: "上游响应解析失败" }));
  return json(data, 200, cors);
};
