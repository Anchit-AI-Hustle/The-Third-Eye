// A language model that runs entirely in the browser (WebLLM on WebGPU): free,
// no key, nothing leaves the device. It answers when no cloud provider can, so
// a reply never ends in "no AI provider is available". The cost is a one-time
// model download the browser caches. It has no tools: it writes and explains,
// it cannot send, open or search.

const WEBLLM_URL = "https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/lib/index.js";
export const LOCAL_AI_KEY = "te_local_ai";
// Tried in order: the first is the better writer, the second fits modest GPUs.
const MODELS = ["Llama-3.2-3B-Instruct-q4f16_1-MLC", "Llama-3.2-1B-Instruct-q4f32_1-MLC"];
// Both models read 4096 tokens; this leaves room for the reply.
const MAX_INPUT_CHARS = 7000;

export interface LocalMessage { role: "system" | "user" | "assistant"; content: string }
type Chunk = { choices: { delta?: { content?: string } }[] };
type Engine = {
  chat: { completions: { create: (o: object) => Promise<AsyncIterable<Chunk>> } };
  interruptGenerate: () => void;
};
type Importer = () => Promise<{ CreateMLCEngine: (model: string, o: object) => Promise<unknown> }>;

let engine: Engine | null = null;
let loading: Promise<Engine | null> | null = null;
let failed = false;
let progress = 0;

export const localModelProgress = () => progress;
export const localModelReady = () => engine !== null;
export const localModelSupported = () => typeof navigator !== "undefined" && "gpu" in navigator;

// On by default on a computer; on a phone it waits to be switched on, since
// the model is a download of a gigabyte or two.
export function localModelOn(): boolean {
  try {
    const set = localStorage.getItem(LOCAL_AI_KEY);
    if (set) return set === "1";
  } catch { /* storage blocked: fall through to the default */ }
  return typeof navigator !== "undefined" && !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

const importWebLlm: Importer = () => import(/* webpackIgnore: true */ WEBLLM_URL);

export function loadLocalModel(importer: Importer = importWebLlm): Promise<Engine | null> {
  if (engine) return Promise.resolve(engine);
  if (failed || !localModelSupported()) return Promise.resolve(null);
  loading ??= (async () => {
    try {
      const { CreateMLCEngine } = await importer();
      for (const model of MODELS) {
        try {
          engine = (await CreateMLCEngine(model, {
            initProgressCallback: (p: { progress?: number }) => { if (typeof p?.progress === "number") progress = p.progress; },
          })) as Engine;
          progress = 1;
          return engine;
        } catch (e) {
          console.warn(`on-device model ${model} did not load:`, e);
        }
      }
      failed = true;
      return null;
    } catch (e) {
      console.warn("on-device model unavailable:", e);
      failed = true;
      return null;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/** The system line, then as many of the latest turns as fit the model's window. */
export function fitMessages(system: string, turns: LocalMessage[], max = MAX_INPUT_CHARS): LocalMessage[] {
  const kept: LocalMessage[] = [];
  let used = system.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    const room = max - used;
    if (room < 200 && kept.length) break;
    const content = turns[i].content.slice(-Math.max(room, 200));
    kept.unshift({ ...turns[i], content });
    used += content.length;
  }
  return [{ role: "system", content: system }, ...kept];
}

export function localSystemPrompt(agentName: string, userName?: string): string {
  return [
    `You are ${agentName}, a personal assistant${userName ? ` talking to ${userName}` : ""}.`,
    `Today is ${new Date().toLocaleDateString("en-IN", { dateStyle: "full" })}.`,
    "You are running on the user's own device because the cloud AI is unavailable. You have no tools: you cannot send messages or email, open apps, search the web or change their data, and you must never say you did.",
    "Do the writing and thinking part of the request in full. Asked for an email, a message, a plan or an explanation, write the complete, ready-to-use text in the user's language, then say in one line what they still need to do themselves (for example, send it).",
    "Be accurate. If a fact may be out of date or you are unsure, say so plainly.",
  ].join("\n");
}

/** Streams a reply through onText. False when the model can't run here, so the caller keeps its error. */
export async function answerLocally(
  messages: LocalMessage[], onText: (delta: string) => void, signal?: AbortSignal, importer?: Importer,
): Promise<boolean> {
  const model = await loadLocalModel(importer);
  if (!model || signal?.aborted) return false;
  const stop = () => model.interruptGenerate();
  signal?.addEventListener("abort", stop);
  try {
    let any = false;
    const stream = await model.chat.completions.create({ messages, stream: true, temperature: 0.6, max_tokens: 1400 });
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) { any = true; onText(delta); }
      if (signal?.aborted) break;
    }
    return any;
  } catch (e) {
    console.error("on-device model failed to answer:", e);
    // A lost GPU device leaves the engine unusable; the next reply loads it afresh from the cache.
    engine = null;
    return false;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** Test-only. */
export function resetLocalModel() {
  engine = null; loading = null; failed = false; progress = 0;
}
