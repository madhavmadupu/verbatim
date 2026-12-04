// Verbatim: Gemini function-calling loop.
// Gemini receives declarations for the verified tools it is given, chooses
// which to call and in what order, and we execute them. The loop never
// writes anything itself: tools are read/compute/draft only, and ledger
// writes stay in executeApproval, behind the human gate.
// Throws when there is no key or Gemini fails or times out; the caller falls
// back to the fixed chain.

import type { Content, FunctionCallPart, FunctionCallingMode, FunctionDeclaration, Part, SchemaType } from "@google/generative-ai";
import { getClient, DRAFT_MODEL } from "./gemini";

export interface Tool {
  description: string;
  /** Every param is a required string. */
  params: Record<string, string>;
  run: (args: Record<string, string>) => unknown | Promise<unknown>;
}

export interface LoopTurn {
  turn: number;
  ms: number;
  tokensIn?: number;
  tokensOut?: number;
  calls: { name: string; args: Record<string, string>; status: string; ms: number }[];
}

const MAX_TURNS = 6;
const LOOP_TIMEOUT_MS = 20_000;

const declare = (tools: Record<string, Tool>): FunctionDeclaration[] =>
  Object.entries(tools).map(([name, t]) => ({
    name,
    description: t.description,
    parameters: {
      type: "object" as SchemaType,
      properties: Object.fromEntries(Object.entries(t.params).map(([k, d]) => [k, { type: "string" as SchemaType.STRING, description: d }])),
      required: Object.keys(t.params),
    },
  }));

/** Run the loop; resolves with the tool names in the order Gemini called them. */
export async function runToolLoop(
  system: string,
  prompt: string,
  tools: Record<string, Tool>,
  onTurn: (t: LoopTurn) => void
): Promise<{ calls: string[]; turns: number; capped: boolean }> {
  const gemini = getClient();
  if (!gemini) throw new Error("no Gemini client");
  // No sampling parameters: model defaults only.
  const model = gemini.getGenerativeModel({
    model: DRAFT_MODEL,
    systemInstruction: system,
    tools: [{ functionDeclarations: declare(tools) }],
    toolConfig: { functionCallingConfig: { mode: "AUTO" as FunctionCallingMode } },
  });

  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`Gemini tool loop timed out after ${LOOP_TIMEOUT_MS / 1000}s`));
    }, LOOP_TIMEOUT_MS);
  });

  const loop = async () => {
    const contents: Content[] = [{ role: "user", parts: [{ text: prompt }] }];
    const order: string[] = [];
    for (let turn = 1; turn <= MAX_TURNS; turn++) {
      const t0 = Date.now();
      const { response } = await model.generateContent({ contents }, { signal: ac.signal });
      const content = response.candidates?.[0]?.content;
      const calls = (content?.parts ?? []).filter((p): p is FunctionCallPart => !!p.functionCall);
      if (!content || calls.length === 0) return { calls: order, turns: turn, capped: false };
      // The model's content goes back unchanged so any thought signature survives.
      contents.push(content);

      // Every call in the response is answered, all together, in one turn.
      const done: LoopTurn["calls"] = [];
      const parts: Part[] = [];
      for (const { functionCall: c } of calls) {
        if (ac.signal.aborted) throw new Error("Gemini tool loop timed out");
        const args = Object.fromEntries(Object.entries(c.args ?? {}).map(([k, v]) => [k, String(v)]));
        const tool = tools[c.name];
        const t1 = Date.now();
        let out: Record<string, unknown>;
        if (!tool) {
          out = { status: "error", message: `Unknown tool ${c.name}. Available: ${Object.keys(tools).join(", ")}`, retryable: false };
        } else {
          try {
            out = { status: "ok", ...(await tool.run(args) as object) };
          } catch (e) {
            out = { status: "error", message: e instanceof Error ? e.message : String(e), retryable: true };
          }
        }
        if (tool) order.push(c.name);
        done.push({ name: c.name, args, status: String(out.status), ms: Date.now() - t1 });
        parts.push({ functionResponse: { name: c.name, response: out } });
      }
      contents.push({ role: "user", parts });
      onTurn({
        turn,
        ms: Date.now() - t0,
        tokensIn: response.usageMetadata?.promptTokenCount,
        tokensOut: response.usageMetadata?.candidatesTokenCount,
        calls: done,
      });
    }
    return { calls: order, turns: MAX_TURNS, capped: true };
  };

  try {
    return await Promise.race([loop(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
