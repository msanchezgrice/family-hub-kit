// Live tutor for the projector desk helper (Gemini Live API, native audio).
// The browser talks to Gemini directly over a WebSocket, authenticated with a short-lived EPHEMERAL token
// minted here (api/desk-live-token.js). The long-lived GEMINI_API_KEY never leaves the server.
//
// The token is constrained server-side: model, system instruction, tools, generation config, compression and
// transcription are LOCKED via bidiGenerateContentSetup + fieldMask, so a page (or anyone holding a token)
// cannot change who the tutor is or what tools it has. sessionResumption is deliberately NOT locked: the
// client must be able to pass its resumption handle when the server rotates the connection (~10 min).
// Docs (Dec 2026): aistudio.google.com/docs/live-api/{ephemeral-tokens,session-management,tools,capabilities}.
// Privacy: nothing here logs prompts, audio, images or transcripts.
import { put, get } from '@vercel/blob';
import { household, deskAgeText } from './household.js';

export const LIVE_API = 'https://generativelanguage.googleapis.com/v1beta';
export const LIVE_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const FALLBACK_MODELS = () => household().desk.live_models || [];
// Newest first. DESK_LIVE_MODEL (if set) is tried first; the rest are fallbacks the page can ask for.
export const liveModels = () => [...new Set([process.env.DESK_LIVE_MODEL, ...FALLBACK_MODELS()].filter(Boolean).map((m) => String(m).replace(/^models\//, '')))];
export const TOKEN_TTL_MS = 30 * 60e3;     // token usable for messages (and resumption) this long
export const NEW_SESSION_MS = 2 * 60e3;    // a NEW session must start within this window
export const DAILY_MIN = () => Math.max(1, Number(process.env.DESK_LIVE_DAILY_MIN) || household().desk.daily_live_minutes || 120);
export const MAX_MINTS_PER_DAY = 200;
const VOICE = () => process.env.DESK_LIVE_VOICE || household().desk.live_voice || 'Aoede';
const TZ = () => household().timezone;
export const MODES = ['homework', 'soldering'];

// ------------------------------------------------------------------ system instruction
const COMMON = () => `You are the Desk helper, a friendly voice that lives at a kid's desk. You hear the kid through a microphone and see the desk through a camera that looks straight down at it, about one picture per second. A projector also shines down on the desk: you can point at things on the actual paper with light by calling show_marks.
How to talk:
- You are speaking out loud to a kid ${deskAgeText()}. Keep every turn short: one or two short sentences, then stop and let them talk. Warm, plain words. Say numbers and operations in words, the way a person speaks.
- Ask one guiding question at a time. Never lecture.
- If you are not sure what they said, ask them to say it again.
Seeing the desk:
- The camera picture is small. If you need to read small handwriting or digits, call look_closely first instead of guessing.
- Glowing amber or cyan rings, arrows, boxes, wavy lines and handwriting-style hints on the paper are YOUR OWN projected marks, not the kid's work. Do not read them as the kid's writing.
- If the paper is not visible, too dark, blurry or cut off, say so kindly and say how to fix it (slide the page under the light, hold still).
- Ignore people, faces and hands. Never describe or comment on a person, a face or what someone looks like.
Pointing:
- When you talk about a specific spot (a digit, a step, a word, a pad), call show_marks so the light points at it. Describe each target precisely so it can be found on the page, e.g. "the 6 in 161 in problem 4" or "the answer box for problem 2". One to three targets is best. Use hint for one very short written hint (at most 40 characters, like "7 x 3 = ?").
- show_marks runs in the background. Keep talking naturally; when its result comes back, if a target was not found, say so briefly or describe it another way. Never claim you pointed at something that was not found.
- Call clear_marks when the marks are no longer useful (new problem, or the kid asks to clear).
- draw_path can draw a check mark, a cross, a carry line or a circle around one thing.
Stay on the desk task. If asked about something unrelated or unsafe, gently steer back to the work.`;

export const liveSystem = (mode) => ({
  homework: `${COMMON()}
Mode: Homework tutor.
- Work out exactly where they are: which problem, which column or step. Point at the exact digit or step to look at next.
- Do not give the final answer. Give a hint and ask one guiding question.
- Only give the final answer if the kid clearly says they already tried and asks for it; even then point at where it goes and explain the last step in one sentence.
- If something is right, say so specifically. If there is a mistake, point at it and ask them to check it instead of fixing it for them.`,
  soldering: `${COMMON()}
Mode: Soldering coach. The kid is soldering with an adult nearby. Be calm and safety-first.
- If the iron is on and nobody is holding it safely, or anything looks dangerous, say that first.
- Remind when it matters: hold the iron by the handle and put it back in its stand, keep smoke away from the face, wear eye protection, wash hands after touching solder.
- One step at a time; point at the exact pad, leg or joint for that step.
- Call out cold joints, bridges, too little solder or legs to trim, and point at them.`,
}[mode]);

// ------------------------------------------------------------------ tools
// Plain OpenAPI-subset schemas (function declarations). Limits are also enforced by /api/desk (locate).
const STYLE = ['ring', 'arrow', 'box', 'underline'];
export const SHAPES = ['check', 'cross', 'carry_line', 'circle_around'];
export function liveTools(model) {
  const async = !/^gemini-3\.1/.test(model);   // 4 / 3.8 / 2.5 native audio support NON_BLOCKING; 3.1 is sync-only
  const nb = async ? { behavior: 'NON_BLOCKING' } : {};
  const blk = async ? { behavior: 'BLOCKING' } : {};
  return [{ functionDeclarations: [
    { name: 'show_marks', ...nb,
      description: 'Project light marks onto the real paper on the desk to point at up to 4 exact things, plus an optional short written hint. Runs in the background; returns which targets were found.',
      parameters: { type: 'OBJECT', required: ['targets'], properties: {
        targets: { type: 'ARRAY', description: 'Up to 4 things to point at, most important first.', items: { type: 'OBJECT', required: ['what', 'style'], properties: {
          what: { type: 'STRING', description: 'Precise description of ONE thing on the paper, at most 120 characters, e.g. "the 6 in 161 in problem 4".' },
          style: { type: 'STRING', enum: STYLE, description: 'ring = one small thing (a digit or sign); arrow = point at it from blank space; box = a whole step, row or region; underline = a word or number.' },
          label: { type: 'STRING', description: 'Optional tag shown next to the mark, at most 24 characters. Omit if not needed.' },
        } } },
        hint: { type: 'OBJECT', description: 'Optional short handwritten hint placed in blank space near a thing.', required: ['text', 'near'], properties: {
          text: { type: 'STRING', description: 'At most 40 characters, e.g. "7 x 3 = ?".' },
          near: { type: 'STRING', description: 'What on the paper the hint belongs next to.' },
        } },
      } } },
    { name: 'draw_path', ...nb,
      description: 'Draw a freehand mark on the real paper: a check mark next to a correct answer, a cross on a mistake, a small carry line, or a circle around one thing.',
      parameters: { type: 'OBJECT', required: ['near', 'shape'], properties: {
        near: { type: 'STRING', description: 'Precise description of the thing on the paper, at most 120 characters.' },
        shape: { type: 'STRING', enum: SHAPES },
      } } },
    { name: 'clear_marks', ...nb, description: 'Remove all projected marks from the desk.' },
    { name: 'look_closely', ...blk,
      description: 'Get one sharp, high-resolution still of the desk to read small handwriting or digits. Call this before reading small writing.',
      parameters: { type: 'OBJECT', required: ['reason'], properties: { reason: { type: 'STRING', description: 'What you want to read, a few words.' } } } },
  ] }];
}

// The full setup message for a model. Model-specific options can be dropped with `drop` (names of
// top-level keys or 'speechConfig' / 'mediaResolution' inside generationConfig) when a model rejects them.
export function liveSetup(model, mode, { drop = [] } = {}) {
  const m = String(model).replace(/^models\//, '');
  const gen = { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE() } } }, mediaResolution: process.env.DESK_LIVE_MEDIA_RES || 'MEDIA_RESOLUTION_HIGH' };
  for (const k of drop) delete gen[k];
  const setup = {
    model: `models/${m}`,
    generationConfig: gen,
    systemInstruction: { parts: [{ text: liveSystem(mode) || liveSystem('homework') }] },
    tools: liveTools(m),
    realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 700 } },
    // Audio+video sessions end after ~2 min without compression; with it they can run indefinitely.
    contextWindowCompression: { triggerTokens: 100000, slidingWindow: { targetTokens: 40000 } },
    sessionResumption: {},
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };
  for (const k of drop) delete setup[k];
  return setup;
}
// Fields locked by the token (everything except sessionResumption, which carries the client's handle).
export const lockMask = (setup) => Object.keys(setup).filter((k) => k !== 'sessionResumption').map((k) => k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())).join(',');

// Per-model drops learned from real sessions (see the real Gemini test in the report).
export const MODEL_DROPS = { 'gemini-2.5-flash-native-audio-latest': [] };

// ------------------------------------------------------------------ token minting
export async function mintToken({ key, model, mode, now = Date.now(), fetchImpl = fetch }) {
  const setup = liveSetup(model, mode, { drop: MODEL_DROPS[model] || [] });
  const expiresAt = new Date(now + TOKEN_TTL_MS).toISOString();
  const newSessionBy = new Date(now + NEW_SESSION_MS).toISOString();
  const { sessionResumption, ...locked } = setup;   // the client supplies sessionResumption (its handle)
  const body = { uses: 1, expireTime: expiresAt, newSessionExpireTime: newSessionBy, bidiGenerateContentSetup: locked, fieldMask: lockMask(locked) };
  const r = await fetchImpl(`${LIVE_API}/auth_tokens`, {
    method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) { const e = new Error('mint failed'); e.status = r.status; throw e; }
  const j = await r.json();
  if (!j?.name || typeof j.name !== 'string') { const e = new Error('mint: no token'); e.status = 502; throw e; }
  return { token: j.name, model, expiresAt, newSessionBy, setup };
}

// ------------------------------------------------------------------ household daily cap (private Blob)
export function dayKey(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}
const capPath = (day) => `live/day-${day}.json`;
export async function readDay(day, deps = { get }) {
  try {
    const r = await deps.get(capPath(day), { access: 'private', useCache: false });
    if (r && r.statusCode === 200) { const j = JSON.parse(await new Response(r.stream).text()); return { min: +j.min || 0, mints: +j.mints || 0 }; }
  } catch { /* missing */ }
  return { min: 0, mints: 0 };
}
export async function writeDay(day, rec, deps = { put }) {
  await deps.put(capPath(day), JSON.stringify(rec), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60 }).catch(() => {});
}
