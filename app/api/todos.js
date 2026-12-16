// POST {title, due?} add · PATCH {id, done} toggle · DELETE {id} remove  (signed in)
import { isAuthed } from '../lib/auth.js';
import { addTodo, setTodoDone, deleteTodo, listTodos } from '../lib/tasks.js';

export default async function handler(req, res) {
  if (!isAuthed(req)) return res.status(401).json({ needPassword: true });
  const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  try {
    if (req.method === 'POST') await addTodo(b);
    else if (req.method === 'PATCH') await setTodoDone(String(b.id || ''), !!b.done);
    else if (req.method === 'DELETE') await deleteTodo(String(b.id || ''));
    else if (req.method !== 'GET') { res.setHeader('Allow', 'GET, POST, PATCH, DELETE'); return res.status(405).end(); }
    return res.status(200).json({ todos: await listTodos() });
  } catch (e) {
    console.error("todos", e?.message);
    return res.status(502).json({ error: 'Could not update the to-do list.' });
  }
}
