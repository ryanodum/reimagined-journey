export type AssistantProvider = 'simulator' | 'openai' | 'anthropic' | 'gemini';
export type AssistantPurpose =
  | 'support'
  | 'business'
  | 'coaching'
  | 'voice'
  | 'receptionist'
  | 'marketing'
  | 'summary';
export interface CompletionInput {
  tenantId: string;
  requestId: string;
  purpose: AssistantPurpose;
  instructions: string;
  prompt: string;
  evidence: readonly { label: string; value: string }[];
  history?: readonly { role: 'user' | 'assistant'; text: string }[];
}
export const MAX_ASSISTANT_INPUT_CHARS = 16_000;
export interface Completion {
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  text: string;
  model: string;
}
export interface TextRail {
  complete(input: CompletionInput): Promise<Completion>;
}
export class AssistantProviderError extends Error {}
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
export function inputChars(i: CompletionInput): number {
  return i.instructions.length + i.prompt.length +
    i.evidence.reduce((n, e) => n + e.label.length + e.value.length, 0) +
    (i.history ?? []).reduce((n, h) => n + h.text.length, 0);
}
export function validateAssistantInput(i: CompletionInput) {
  if (
    !i.tenantId ||
    !i.requestId ||
    !i.prompt.trim() ||
    i.prompt.length > 8000 ||
    i.instructions.length > 8000 ||
    i.evidence.length > 40 ||
    i.evidence.some((e) => e.label.length > 140 || e.value.length > 1600) ||
    (i.history?.length ?? 0) > 12 ||
    i.history?.some((v) => v.text.length > 8000) ||
    inputChars(i) > MAX_ASSISTANT_INPUT_CHARS
  )
    throw new AssistantProviderError('The assistant input exceeds its allowed context.');
}
export function assistantTextRail(provider: AssistantProvider): TextRail {
  return {
    async complete(i: CompletionInput) {
      validateAssistantInput(i);
      if (provider === 'simulator') {
        if (process.env.NODE_ENV === 'production')
          throw new AssistantProviderError('Select a configured text provider.');
        const facts = i.evidence.map((e) => e.label + ' — ' + e.value);
        let text = facts.length
          ? facts.join('\n')
          : i.purpose === 'coaching'
            ? 'Review unaccepted quotes, compare response times and follow up with the assigned salesperson.'
            : i.purpose === 'marketing'
              ? 'Contact us to discuss your next service appointment.'
              : i.purpose === 'support'
                ? 'Describe the screen and the action you need help with.'
                : 'There are no matching records in this authorized selection.';
        if(i.purpose==='summary' && facts.length){
          const states=new Map<string,number>();
          for(const fact of i.evidence){const status=fact.value.split(' · ')[0];states.set(status,(states.get(status)??0)+1);}
          const [state,count]=[...states].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))[0];
          const followups:Record<string,string>={awaiting_response:'Check the last delivery before following up with the customer.',draft:'Review scope and pricing on drafts that are ready to send.',lead:'Check which leads have requested an assessment or a quote.',active:'Review the next scheduled visit and assigned staff.',completed:'Check whether the completed work has been invoiced.'};
          text=`${count} of ${facts.length} selected records have status ${state}. ${followups[state]??'Review the next action for records in this status.'}\n${facts.join('\n')}`;
        }
        if(i.purpose==='coaching' && /campaign|newsletter|marketing|subject line|email copy|social post/i.test(i.prompt)){
          const subject=/maintenance|season/i.test(i.prompt)?'Plan your next maintenance visit':'Book your next service visit';
          text=`Subject: ${subject}\n\nHi [first name],\nIs there work you would like us to take care of? Reply with a description or choose a time using [booking link]. We can confirm the scope and provide a quote before scheduling.\n\n[Business name]`;
        }
        return { text, model: 'fieldwork-local-text-v1', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
      }
      const providers = {
        openai: { key: 'FSM_OPENAI_API_KEY', model: process.env.FSM_OPENAI_TEXT_MODEL ?? 'gpt-4.1-mini' },
        anthropic: {
          key: 'FSM_ANTHROPIC_API_KEY',
          model: process.env.FSM_ANTHROPIC_TEXT_MODEL ?? 'claude-sonnet-4-5',
        },
        gemini: { key: 'FSM_GEMINI_API_KEY', model: process.env.FSM_GEMINI_TEXT_MODEL ?? 'gemini-2.5-flash' },
      } as const;
      const config = providers[provider],
        key = process.env[config.key],
        model = config.model;
      if (!key || !/^[a-zA-Z\d._:-]{1,120}$/.test(model))
        throw new AssistantProviderError('Configure the selected text provider.');
      // The provider only receives the role-filtered projection. It receives no credentials or executable tools.
      const history = (i.history ?? []).map((r) => ({ role: r.role, content: r.text })),
        content = JSON.stringify({ question: i.prompt, records: i.evidence });
      let url: string, headers: Record<string, string>, body: unknown;
      if (provider === 'openai') {
        url = 'https://api.openai.com/v1/chat/completions';
        headers = { Authorization: 'Bearer ' + key };
        body = {
          model,
          messages: [{ role: 'system', content: i.instructions }, ...history, { role: 'user', content }],
          max_completion_tokens: 900,
        };
      } else if (provider === 'anthropic') {
        url = 'https://api.anthropic.com/v1/messages';
        headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
        body = {
          model,
          system: i.instructions,
          messages: [...history, { role: 'user', content }],
          max_tokens: 900,
        };
      } else {
        url =
          'https://generativelanguage.googleapis.com/v1beta/models/' +
          encodeURIComponent(model) +
          ':generateContent';
        headers = { 'x-goog-api-key': key };
        body = {
          systemInstruction: { parts: [{ text: i.instructions }] },
          contents: [
            ...history.map((h) => ({
              role: h.role === 'assistant' ? 'model' : 'user',
              parts: [{ text: h.content }],
            })),
            { role: 'user', parts: [{ text: content }] },
          ],
          generationConfig: { maxOutputTokens: 900 },
        };
      }
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
        });
      } catch {
        throw new AssistantProviderError('Text provider unavailable.');
      }
      if (!response.ok)
        throw new AssistantProviderError('Text provider returned HTTP ' + response.status + '.');
      const data = await response.json(),
        text =
          provider === 'openai'
            ? data.choices?.[0]?.message?.content
            : provider === 'anthropic'
              ? data.content
                  ?.filter((p: { type: string }) => p.type === 'text')
                  .map((p: { text: string }) => p.text)
                  .join('')
              : data.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? '').join('');
      if (typeof text !== 'string' || !text.trim() || text.length > 40000)
        throw new AssistantProviderError('Text provider returned no usable answer.');
      let inputTokens: number, outputTokens: number, totalTokens: number;
      if (provider === 'anthropic') {
        inputTokens = tokenCount(data.usage?.input_tokens);
        outputTokens = tokenCount(data.usage?.output_tokens);
        totalTokens = tokenCount(data.usage?.total_tokens);
      } else if (provider === 'gemini') {
        inputTokens = tokenCount(data.usageMetadata?.promptTokenCount);
        outputTokens = tokenCount(data.usageMetadata?.candidatesTokenCount);
        totalTokens = tokenCount(data.usageMetadata?.totalTokenCount);
      } else {
        inputTokens = tokenCount(data.usage?.prompt_tokens);
        outputTokens = tokenCount(data.usage?.completion_tokens);
        totalTokens = tokenCount(data.usage?.total_tokens);
      }
      if (totalTokens === 0) totalTokens = inputTokens + outputTokens;
      return { text, model, usage: { inputTokens, outputTokens, totalTokens } };
    },
  };
}
