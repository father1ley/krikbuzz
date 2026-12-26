// One function, three providers. Returns null on any failure so callers always have a fallback.
export function createLlm(env = process.env) {
  const openaiStyle = (url, key, model) => ({
    url, headers: { authorization: `Bearer ${key}` },
    body: (system, user, max) => ({ model, max_tokens: max, temperature: 0.4, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    read: (json) => json.choices?.[0]?.message?.content,
  });

  let provider = null, name = null;
  if (env.GROQ_API_KEY) {
    name = 'groq';
    provider = openaiStyle(env.LLM_URL || 'https://api.groq.com/openai/v1/chat/completions', env.GROQ_API_KEY, env.LLM_MODEL || 'llama-3.1-8b-instant');
  } else if (env.OPENROUTER_API_KEY) {
    name = 'openrouter';
    provider = openaiStyle(env.LLM_URL || 'https://openrouter.ai/api/v1/chat/completions', env.OPENROUTER_API_KEY, env.LLM_MODEL || 'meta-llama/llama-3.1-8b-instruct');
  } else if (env.GEMINI_API_KEY) {
    name = 'gemini';
    const model = env.LLM_MODEL || 'gemini-3.5-flash-lite';
    provider = {
      url: env.LLM_URL || `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY },
      body: (system, user, max) => ({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: { maxOutputTokens: max, temperature: 0.4 } }),
      read: (json) => json.candidates?.[0]?.content?.parts?.[0]?.text,
    };
  }

  let coolUntil = 0; // back off after a rate limit
  async function complete(system, user, { maxTokens = 80, timeoutMs = 3000 } = {}) {
    if (!provider || Date.now() < coolUntil) return null;
    try {
      const res = await fetch(provider.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...provider.headers },
        body: JSON.stringify(provider.body(system, user, maxTokens)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429) coolUntil = Date.now() + 15000;
      if (!res.ok) { console.warn(`llm ${name}: HTTP ${res.status}`); return null; }
      return provider.read(await res.json())?.trim() || null;
    } catch (err) {
      console.warn(`llm ${name}: ${err.name}`);
      return null;
    }
  }

  return { name, enabled: Boolean(provider), complete };
}
