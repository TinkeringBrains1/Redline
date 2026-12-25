import type { AppEnv } from '../../config/env.js';
import type { DelayClassification, SupportTools, ToolCallTrace } from './support.tools.js';

const KNOWN_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

const GEMINI_TOOL_DECLARATIONS = [
  {
    name: 'get_order_status',
    description: 'Fetch the exact current status, payment status, total, and timestamps for an order.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_history',
    description: 'Fetch dispatch offer attempts, timeouts, and status audit events for an order.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_eta',
    description: 'Fetch assigned rider online status, location, and live ETA in seconds.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay_reason',
    description: 'Classify the operational delay reason for an order from real timestamps and offer data.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
];

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
  }>;
}

export interface SupportAnswer {
  answer: string;
  order_status: string;
  eta_seconds: number | null;
  delay_classification: DelayClassification;
  tool_calls: ToolCallTrace[];
  source: 'gemini' | 'deterministic_fallback';
}

function buildDeterministicAnswer(
  statusData: Record<string, unknown>,
  etaData: Record<string, unknown>,
  delay: DelayClassification,
): string {
  const status = String(statusData.status ?? 'UNKNOWN');
  const paymentStatus = String(statusData.payment_status ?? 'UNKNOWN');
  const etaSeconds =
    typeof etaData.eta_seconds === 'number' ? etaData.eta_seconds : null;

  const etaClause =
    etaSeconds !== null && etaSeconds > 0
      ? ` Estimated time to arrival is approximately ${Math.max(1, Math.round(etaSeconds / 60))} minute(s) (${etaSeconds}s).`
      : etaSeconds === 0
        ? ''
        : ' No live rider ETA is available yet.';

  const paymentClause =
    status === 'PLACED' && paymentStatus !== 'SUCCEEDED'
      ? ` Payment status is ${paymentStatus}.`
      : '';

  return `Your order is currently ${status}.${paymentClause}${etaClause} Delay assessment (${delay.reason_code}): ${delay.explanation}`;
}

/**
 * Guardrail: ensures any status token mentioned by Gemini actually matches the real DB status.
 */
function hasHallucinatedStatus(text: string, actualStatus: string): boolean {
  const upper = text.toUpperCase();
  for (const s of KNOWN_STATUSES) {
    if (s === actualStatus) continue;
    const regex = new RegExp(`\\b(IS|CURRENTLY|STATUS IS|STATUS:)\\s+${s}\\b`);
    if (regex.test(upper)) {
      return true;
    }
  }
  return false;
}

async function callGemini(
  env: AppEnv,
  contents: Array<{ role: string; parts: GeminiPart[] }>,
): Promise<GeminiResponse> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: {
        parts: [
          {
            text: 'You are Tomato Live support assistant. Always use the provided tools to read real order status, dispatch history, rider ETA, and delay classification. Never invent or guess an order status, rider, or ETA. Cite the exact order status returned by get_order_status.',
          },
        ],
      },
      contents,
      tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 400,
      },
    }),
    signal: AbortSignal.timeout(12_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini API error ${res.status}: ${body.slice(0, 200)}`);
  }

  return (await res.json()) as GeminiResponse;
}

export async function answerSupportQuestion(
  env: AppEnv,
  tools: SupportTools,
  orderId: string,
  question: string,
): Promise<SupportAnswer> {
  const toolCalls: ToolCallTrace[] = [];

  const executeTool = async (name: string, targetOrderId: string): Promise<Record<string, unknown>> => {
    const safeId = targetOrderId || orderId;
    if (name === 'get_order_status') {
      const result = await tools.getOrderStatus(safeId);
      toolCalls.push({ tool: name, args: { order_id: safeId }, result });
      return result;
    }
    if (name === 'get_dispatch_history') {
      const result = await tools.getDispatchHistory(safeId);
      toolCalls.push({ tool: name, args: { order_id: safeId }, result });
      return result;
    }
    if (name === 'get_rider_eta') {
      const result = await tools.getRiderEta(safeId);
      toolCalls.push({ tool: name, args: { order_id: safeId }, result });
      return result;
    }
    if (name === 'classify_delay_reason') {
      const result = (await tools.classifyDelayReason(safeId)) as unknown as Record<string, unknown>;
      toolCalls.push({ tool: name, args: { order_id: safeId }, result });
      return result;
    }
    return { error: `Unknown tool: ${name}` };
  };

  // Always run ground-truth reads if Gemini is not configured
  if (!env.GEMINI_API_KEY) {
    const statusData = await executeTool('get_order_status', orderId);
    await executeTool('get_dispatch_history', orderId);
    const etaData = await executeTool('get_rider_eta', orderId);
    const delay = (await tools.classifyDelayReason(orderId)) as DelayClassification;
    toolCalls.push({
      tool: 'classify_delay_reason',
      args: { order_id: orderId },
      result: delay as unknown as Record<string, unknown>,
    });

    return {
      answer: buildDeterministicAnswer(statusData, etaData, delay),
      order_status: String(statusData.status ?? 'UNKNOWN'),
      eta_seconds: typeof etaData.eta_seconds === 'number' ? etaData.eta_seconds : null,
      delay_classification: delay,
      tool_calls: toolCalls,
      source: 'deterministic_fallback',
    };
  }

  // Gemini tool-calling loop (up to 4 turns)
  let statusData: Record<string, unknown> | null = null;
  let etaData: Record<string, unknown> | null = null;
  let delayData: DelayClassification | null = null;

  try {
    const contents: Array<{ role: string; parts: GeminiPart[] }> = [
      {
        role: 'user',
        parts: [
          {
            text: `Order ID: ${orderId}\nCustomer question: ${question}`,
          },
        ],
      },
    ];

    let finalText = '';
    for (let turn = 0; turn < 4; turn++) {
      const response = await callGemini(env, contents);
      const candidateParts = response.candidates?.[0]?.content?.parts ?? [];
      const calls = candidateParts.filter((p) => p.functionCall);

      if (calls.length === 0) {
        finalText = candidateParts
          .map((p) => p.text ?? '')
          .join('')
          .trim();
        break;
      }

      contents.push({ role: 'model', parts: candidateParts });
      const responseParts: GeminiPart[] = [];

      for (const callPart of calls) {
        const fc = callPart.functionCall!;
        // Force order_id scope so Gemini cannot probe another customer's order
        const result = await executeTool(fc.name, orderId);
        if (fc.name === 'get_order_status') statusData = result;
        if (fc.name === 'get_rider_eta') etaData = result;
        if (fc.name === 'classify_delay_reason') delayData = result as unknown as DelayClassification;

        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: result,
          },
        });
      }

      contents.push({ role: 'user', parts: responseParts });
    }

    // Guarantee ground-truth values even if Gemini skipped a tool call
    if (!statusData) statusData = await executeTool('get_order_status', orderId);
    if (!etaData) etaData = await executeTool('get_rider_eta', orderId);
    if (!delayData) {
      delayData = await tools.classifyDelayReason(orderId);
      toolCalls.push({
        tool: 'classify_delay_reason',
        args: { order_id: orderId },
        result: delayData as unknown as Record<string, unknown>,
      });
    }

    const actualStatus = String(statusData.status ?? 'UNKNOWN');
    const safeAnswer =
      finalText && !hasHallucinatedStatus(finalText, actualStatus)
        ? finalText
        : buildDeterministicAnswer(statusData, etaData, delayData);

    return {
      answer: safeAnswer,
      order_status: actualStatus,
      eta_seconds: typeof etaData.eta_seconds === 'number' ? etaData.eta_seconds : null,
      delay_classification: delayData,
      tool_calls: toolCalls,
      source: 'gemini',
    };
  } catch {
    // Graceful grounded fallback if Gemini API is temporarily unreachable
    if (!statusData) statusData = await executeTool('get_order_status', orderId);
    if (!etaData) etaData = await executeTool('get_rider_eta', orderId);
    if (!delayData) {
      delayData = await tools.classifyDelayReason(orderId);
      toolCalls.push({
        tool: 'classify_delay_reason',
        args: { order_id: orderId },
        result: delayData as unknown as Record<string, unknown>,
      });
    }

    return {
      answer: buildDeterministicAnswer(statusData, etaData, delayData),
      order_status: String(statusData.status ?? 'UNKNOWN'),
      eta_seconds: typeof etaData.eta_seconds === 'number' ? etaData.eta_seconds : null,
      delay_classification: delayData,
      tool_calls: toolCalls,
      source: 'deterministic_fallback',
    };
  }
}
