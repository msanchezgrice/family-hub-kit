// Household to-do list = a Google Tasks list (google.tasks_list, default "Family") in the connected account.
import { accessToken } from './google.js';
import { household } from './household.js';

const API = 'https://tasks.googleapis.com/tasks/v1';
async function t(path, opts = {}) {
  const r = await fetch(API + path, { ...opts, headers: { Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json' } });
  if (r.status === 204) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`tasks ${r.status}: ${j.error?.message || ''}`);
  return j;
}

let listId = null;
async function familyList() {
  if (listId) return listId;
  const title = household().google.tasks_list || 'Family';
  const lists = (await t('/users/@me/lists?maxResults=100')).items || [];
  const found = lists.find((l) => l.title === title);
  listId = found ? found.id : (await t('/users/@me/lists', { method: 'POST', body: JSON.stringify({ title }) })).id;
  return listId;
}

export async function listTodos() {
  const id = await familyList();
  const items = (await t(`/lists/${id}/tasks?showCompleted=true&showHidden=true&maxResults=100`)).items || [];
  const cutoff = Date.now() - 2 * 86400e3; // keep finished items visible for 2 days
  return items
    .filter((x) => x.title && (x.status !== 'completed' || new Date(x.completed).getTime() > cutoff))
    .map((x) => ({ id: x.id, title: x.title, notes: x.notes || '', due: x.due ? x.due.slice(0, 10) : null, done: x.status === 'completed' }))
    .sort((a, b) => (a.done - b.done) || ((a.due || '9999') > (b.due || '9999') ? 1 : -1));
}

const clean = (s, n) => String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);
export async function addTodo({ title, due, notes }) {
  const id = await familyList();
  const body = { title: clean(title, 120) };
  if (!body.title) throw new Error('empty');
  if (/^\d{4}-\d{2}-\d{2}$/.test(due || '')) body.due = due + 'T00:00:00.000Z';
  if (notes) body.notes = clean(notes, 500);
  return t(`/lists/${id}/tasks`, { method: 'POST', body: JSON.stringify(body) });
}
export async function setTodoDone(taskId, done) {
  const id = await familyList();
  return t(`/lists/${id}/tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH',
    body: JSON.stringify(done ? { status: 'completed' } : { status: 'needsAction', completed: null }) });
}
export async function deleteTodo(taskId) {
  const id = await familyList();
  return t(`/lists/${id}/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
}
