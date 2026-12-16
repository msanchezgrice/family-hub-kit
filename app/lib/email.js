import { addDays, dayLabel, weekUrl } from './google.js';
import { schoolDays } from './week.js';
import { productName, calendars } from './household.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const MARK = { family: '●', kids: '◆' };

const t12 = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')}`; };
export function weeklyEmail(week, days, plan, { reminder = false, settings } = {}) {
  const dBy = t12(settings.dropoffBy), pBy = t12(settings.pickupBy), dn = (settings.dateNights || []).join(' or ');
  const hasDateNight = (settings.dateNights || []).length > 0;
  const hasKids = calendars().some((c) => c.kind === 'kids');
  const url = weekUrl(week);
  const range = `${dayLabel(week, { month: 'short', day: 'numeric' })} – ${dayLabel(addDays(week, 6), { month: 'short', day: 'numeric' })}`;
  const subject = reminder ? `Reminder: drop-offs & pick-ups for ${range}` : `This week: ${range} — who's doing drop-off & pick-up?`;

  const rows = days.map((d) => {
    const items = d.items.length
      ? d.items.map((i) => `<div style="margin:2px 0"><span style="color:#666;display:inline-block;width:62px">${esc(i.time)}</span>${MARK[i.kind]} ${esc(i.title)}</div>`).join('')
      : '<div style="color:#999">Nothing planned</div>';
    return `<tr><td style="padding:10px 12px 10px 0;vertical-align:top;font-weight:700;white-space:nowrap;border-top:1px solid #eee">${esc(d.short)} <span style="color:#888;font-weight:500">${esc(dayLabel(d.ymd, { month: 'short', day: 'numeric' }))}</span></td>
      <td style="padding:10px 0;vertical-align:top;border-top:1px solid #eee;font-size:15px">${items}</td></tr>`;
  }).join('');

  const answered = schoolDays().some((o) => plan.slots[`dropoff-${addDays(week, o)}`] || plan.slots[`noschool-${addDays(week, o)}`]);
  const intro = reminder
    ? 'A few drop-offs or pick-ups for this week are still open.'
    : (answered ? 'Some of this week is already filled in — take a look and finish the rest.' : (hasDateNight ? 'Two quick questions for the week ahead:' : 'One quick question for the week ahead:'));

  const html = `<!doctype html><html><body style="margin:0;background:#f4f2ed;font-family:-apple-system,Segoe UI,Inter,Arial,sans-serif;color:#1e2124">
  <div style="max-width:600px;margin:0 auto;padding:28px 20px">
    <div style="font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#888;font-weight:700">${esc(productName())} · ${esc(range)}</div>
    <h1 style="font-size:26px;margin:8px 0 14px;line-height:1.2">${reminder ? 'Still need a few answers' : 'Plan the week'}</h1>
    <p style="font-size:16px;line-height:1.5;margin:0 0 16px">${intro}</p>
    <ol style="font-size:16px;line-height:1.6;margin:0 0 20px;padding-left:22px">
      <li><b>Who's doing drop-off (by ${dBy}) and pick-up (by ${pBy})</b> each day?</li>
      ${hasDateNight ? `<li><b>Date night</b> — ${esc(dn)}, and who's covering the kids?</li>` : ''}
    </ol>
    <a href="${url}" style="display:inline-block;background:#3f7a63;color:#fff;text-decoration:none;font-weight:700;font-size:17px;padding:14px 22px;border-radius:12px">Answer in 30 seconds</a>
    <p style="font-size:13px;color:#888;margin:10px 0 26px">Answers go straight onto the family calendar and everyone's phones.</p>
    <div style="background:#fff;border-radius:16px;padding:16px 18px">
      <div style="font-size:13px;letter-spacing:.12em;text-transform:uppercase;color:#888;font-weight:700;margin-bottom:6px">On the calendar</div>
      <table style="border-collapse:collapse;width:100%">${rows}</table>
      <div style="font-size:12px;color:#999;margin-top:10px">● Family${hasKids ? " · ◆ Kids' activities" : ''}</div>
    </div>
  </div></body></html>`;

  const text = `${subject}\n\n${intro}\n1) Who's doing drop-off (by ${dBy}) and pick-up (by ${pBy}) each day?\n${hasDateNight ? `2) Date night — ${dn}, and who's covering?\n` : ''}\nAnswer here: ${url}\n\nOn the calendar:\n` +
    days.map((d) => `${d.short} ${dayLabel(d.ymd, { month: 'short', day: 'numeric' })}: ${d.items.length ? d.items.map((i) => `${i.time} ${i.title}`).join('; ') : 'nothing planned'}`).join('\n');
  return { subject, html, text };
}
