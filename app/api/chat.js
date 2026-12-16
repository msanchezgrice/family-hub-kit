// POST /api/chat { messages: [{role:'user'|'assistant', content:string}] } -> { reply, changed }
// Household assistant: reads the calendar/plan/to-dos/house and can update them through tools.
// Needs ANTHROPIC_API_KEY; returns 503 with a hint when it's missing.
import Anthropic from '@anthropic-ai/sdk';
import { isAuthed, sessionEmail } from '../lib/auth.js';
import { localParts, addDays, at, insertEvent, WRITE_CAL, TZ, mondayOf } from '../lib/google.js';
import { upcoming } from '../lib/calendar.js';
import { loadPlan, savePlan } from '../lib/week.js';
import { listTodos, addTodo, setTodoDone } from '../lib/tasks.js';
import { getSettings } from '../lib/settings.js';
import { actionHelp, queueCommand, loadSummary, recentCommands } from '../lib/home.js';
import { household, feature, parentNames, actionsList, secret } from '../lib/household.js';

const MODEL = () => process.env.CHAT_MODEL || household().chat.model;

// Strict tool schemas: no minimum/maximum/length keywords (they are rejected); limits live in descriptions.
function tools() {
  const names = parentNames();
  const t = [
    { name: 'get_calendar', description: 'Events (family, kids, holidays, and the drop-off/pick-up/date-night plan) for today and the next N days.',
      strict: true, input_schema: { type: 'object', additionalProperties: false, required: ['days'], properties: { days: { type: 'integer', description: '1 to 14' } } } },
    { name: 'add_event', description: 'Add an event or reminder to the shared family Google Calendar (everyone sees it, with a phone notification at the start time). For something that repeats every day, set repeat_days to the number of days (e.g. 14 for two weeks); 1 means once.',
      strict: true, input_schema: { type: 'object', additionalProperties: false, required: ['title', 'date', 'time', 'minutes', 'repeat_days'],
        properties: { title: { type: 'string' }, date: { type: 'string', description: 'first day, YYYY-MM-DD' }, time: { type: 'string', description: `HH:MM 24-hour local time (${TZ()}), or "" for all-day` },
          minutes: { type: 'integer', description: 'length in minutes (use 15 for a reminder)' }, repeat_days: { type: 'integer', description: '1 = once; N = every day for N days' } } } },
    { name: 'list_todos', description: 'The household to-do list.', strict: true, input_schema: { type: 'object', additionalProperties: false, properties: {} } },
    { name: 'add_todo', description: 'Add an item to the household to-do list.', strict: true,
      input_schema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string' }, due: { type: 'string', description: 'YYYY-MM-DD, optional' } } } },
    { name: 'complete_todo', description: 'Mark a to-do done (or not done) by id from list_todos.', strict: true,
      input_schema: { type: 'object', additionalProperties: false, required: ['id', 'done'], properties: { id: { type: 'string' }, done: { type: 'boolean' } } } },
  ];
  if (feature('planner')) t.push(
    { name: 'set_run', description: `Set who does school drop-off or pick-up on a school day. who = ${names.map((n) => `"${n}"`).join(', ')}, another name, or "" to clear.`,
      strict: true, input_schema: { type: 'object', additionalProperties: false, required: ['date', 'kind', 'who'],
        properties: { date: { type: 'string', description: 'YYYY-MM-DD' }, kind: { type: 'string', enum: ['dropoff', 'pickup'] }, who: { type: 'string' } } } },
    { name: 'set_date_night', description: 'Set (or clear with date "") the date night for the week containing date, and who covers the kids.',
      strict: true, input_schema: { type: 'object', additionalProperties: false, required: ['date', 'cover', 'week_of'],
        properties: { date: { type: 'string', description: 'YYYY-MM-DD or "" to clear' }, cover: { type: 'string' }, week_of: { type: 'string', description: 'any YYYY-MM-DD in the target week (needed when clearing), else ""' } } } },
  );
  if (actionsList().length) t.push(
    { name: 'home_status', description: 'Latest home snapshot from the house hub (pushed every few minutes): weather, dashboard tiles, devices that are on, cameras (names and last activity only), pets, plus recent home commands and their status.',
      strict: true, input_schema: { type: 'object', additionalProperties: false, properties: {} } },
    { name: 'home_action', description: 'Queue a home device command; the home hub runs it within ~30 s. Allowed actions and params:\n' + actionHelp() + '\nThe result says it was queued, not that it finished; check home_status for done/failed if asked.',
      input_schema: { type: 'object', additionalProperties: false, required: ['action', 'params'],
        properties: { action: { type: 'string', enum: actionsList().map((a) => a.id) }, params: { type: 'object', description: 'parameters for the action, e.g. {"on":false}' } } } },
  );
  return t;
}

async function answersFor(week) {
  const plan = await loadPlan(week);
  const a = { slots: {}, noschool: {}, date: { day: plan.date?.day || '', cover: plan.date?.cover || '' } };
  for (const [k, v] of Object.entries(plan.slots)) {
    if (k.startsWith('noschool-')) a.noschool[k.slice(9)] = true; else a.slots[k] = v.who;
  }
  return a;
}

async function homeStatus() {
  const [s, commands] = await Promise.all([loadSummary(), recentCommands(8)]);
  if (!s) return { error: 'No data from the house yet.' };
  const { cameras, images, history, ...rest } = s;
  return { ...rest, cameras: (cameras || []).map((c) => ({ name: c.name, last_activity: c.last })), recent_commands: commands };
}

async function runTool(name, input, who) {
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  switch (name) {
    case 'get_calendar': return upcoming(Math.min(14, Math.max(1, input.days || 7)));
    case 'set_run': {
      if (!ymd.test(input.date)) return { error: 'date must be YYYY-MM-DD' };
      const week = mondayOf(input.date), a = await answersFor(week);
      a.slots[`${input.kind}-${input.date}`] = input.who.trim();
      await savePlan(week, a); return { ok: true };
    }
    case 'set_date_night': {
      const ref = input.date || input.week_of;
      if (!ymd.test(ref || '')) return { error: 'need date or week_of as YYYY-MM-DD' };
      const week = mondayOf(ref), a = await answersFor(week);
      a.date = { day: input.date || '', cover: input.cover || '' };
      await savePlan(week, a); return { ok: true };
    }
    case 'add_event': {
      if (!ymd.test(input.date)) return { error: 'date must be YYYY-MM-DD' };
      const title = String(input.title || '').trim().slice(0, 200);
      if (!title) return { error: 'title required' };
      const n = Math.min(60, Math.max(1, input.repeat_days | 0 || 1));
      const allDay = !/^\d{1,2}:\d{2}$/.test(input.time || '');
      const ev = { summary: title, extendedProperties: { private: { fhchat: '1' } } };
      if (allDay) Object.assign(ev, { start: { date: input.date }, end: { date: addDays(input.date, 1) }, transparency: 'transparent' });
      else {
        const hhmm = input.time.padStart(5, '0'), mins = Math.min(720, Math.max(5, input.minutes | 0 || 15));
        const end = new Date(new Date(at(input.date, hhmm)).getTime() + mins * 60000);
        ev.start = { dateTime: at(input.date, hhmm), timeZone: TZ() };
        ev.end = { dateTime: end.toISOString(), timeZone: TZ() };
        ev.reminders = { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] };
      }
      if (n > 1) ev.recurrence = [`RRULE:FREQ=DAILY;COUNT=${n}`];
      const r = await insertEvent(WRITE_CAL(), ev);
      return { ok: true, id: r.id, first: input.date, last: addDays(input.date, n - 1), occurrences: n };
    }
    case 'list_todos': return listTodos();
    case 'add_todo': await addTodo(input); return { ok: true };
    case 'complete_todo': await setTodoDone(input.id, input.done); return { ok: true };
    case 'home_status': return homeStatus();
    case 'home_action': { const c = await queueCommand(input.action, input.params || {}, who); return { queued: true, id: c.id, label: c.label }; }
    default: return { error: 'unknown tool' };
  }
}

function systemPrompt(settings) {
  const c = household(), now = localParts();
  const names = parentNames();
  const confirmList = actionsList().filter((a) => a.confirm).map((a) => a.label);
  const home = actionsList().length
    ? `You can also see and control the house through home_status and home_action. You can control ONLY these allow-listed actions:\n${actionHelp()}\nNothing else (no locks, alarms, garage doors or cameras) — say so if asked.${confirmList.length ? `\nBefore running any of these, confirm the exact change with the person unless they already asked for that exact change in this message: ${confirmList.join(', ')}.` : ''}\nCommands are queued and run at home within about 30 seconds; say "queued", not "done".`
    : 'No home devices are connected; say so if asked to control something.';
  const planner = feature('planner')
    ? `\nSchool drop-off is by ${settings.dropoffBy}, pick-up by ${settings.pickupBy} on ${c.planner.school_days.join(', ')}${settings.dateNights.length ? `; date nights are usually ${settings.dateNights.join(' or ')}` : ''}.`
    : '';
  return `You are the household assistant on ${names.length ? names.join(' and ') + "'s" : 'the family'} ${c.product_name} dashboard. Today is ${now.weekday} ${now.date} (${c.timezone}).${planner}
Use the tools to look things up before answering and to make changes when asked. Reminders ("remind us to…") go on the family calendar with add_event; "every morning for 2 weeks" starts today if the time hasn't passed, else tomorrow. Confirm what you changed in one short sentence.
Keep replies brief and plain: a sentence or two, or a short list. Never invent events.
${home}`;
}

export default async function handler(req, res) {
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).end(); }
  if (!feature('chat')) return res.status(404).json({ error: 'Chat is turned off in the household settings.' });
  if (!secret('ANTHROPIC_API_KEY')) return res.status(503).json({ error: 'Chat needs a Claude API key (ANTHROPIC_API_KEY) in the app settings.' });
  let body;
  try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch { return res.status(400).json({ error: 'Bad request.' }); }
  const history = (Array.isArray(body.messages) ? body.messages : []).slice(-20)
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!history.length || history[history.length - 1].role !== 'user') return res.status(400).json({ error: 'Send a message.' });

  const settings = await getSettings();
  const system = systemPrompt(settings);
  const client = new Anthropic({ apiKey: secret('ANTHROPIC_API_KEY') });
  const messages = [...history];
  const WRITES = ['set_run', 'set_date_night', 'add_event', 'add_todo', 'complete_todo', 'home_action'];
  let changed = false;
  try {
    for (let turn = 0; turn < 8; turn++) {
      const r = await client.beta.messages.create({
        model: MODEL(), max_tokens: 16000, system, tools: tools(), messages,
        output_config: { effort: household().chat.effort || 'low' },
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      });
      messages.push({ role: 'assistant', content: r.content });
      if (r.stop_reason === 'refusal') return res.status(200).json({ reply: "Sorry — I can't help with that one.", changed });
      if (r.stop_reason !== 'tool_use') {
        const reply = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        return res.status(200).json({ reply: reply || 'Done.', changed });
      }
      const results = await Promise.all(r.content.filter((b) => b.type === 'tool_use').map(async (b) => {
        try {
          if (WRITES.includes(b.name)) changed = true;
          return { type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(await runTool(b.name, b.input, sessionEmail(req))).slice(0, 20000) };
        } catch (e) {
          return { type: 'tool_result', tool_use_id: b.id, content: String(e.message || e).slice(0, 300), is_error: true };
        }
      }));
      messages.push({ role: 'user', content: results });
    }
    return res.status(200).json({ reply: 'That took too many steps — try asking more simply.', changed });
  } catch (e) {
    console.error('chat', e?.name, e?.status);
    if (e instanceof Anthropic.AuthenticationError) return res.status(503).json({ error: 'The Claude API key was rejected.' });
    if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: 'Busy — try again in a moment.' });
    return res.status(502).json({ error: 'The assistant had a problem. Try again.' });
  }
}
