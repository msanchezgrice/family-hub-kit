// Shared dashboard-tile renderer. Used by the web app (app.html) and the wall tablet page
// (hub/tablet/index.html, which gets a copy of this file from the installer).
// Input: one tile object from the hub summary (see docs/ARCHITECTURE.md, "Home summary"):
//   air        {title, category, values:{pm2_5,voc,no2,co2,hcho,temperature,humidity,...}, outdoor_aqi, fan, filter_life}
//   climate    {title, current, target, low, high, mode, action, humidity}
//   devices    {title, items:[{label, entity, state, detail}]}
//   sensors    {title, items:[{label, value, unit}]}
//   irrigation {title, zones:[{n, on}], rain_sensor, rain_delay}
//   network    {title, up, down_mbps, up_mbps}
// Output: an HTML string (all text escaped). No network access, no globals besides window.HubTiles.
(function (root) {
  'use strict';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const round = (v, d = 0) => (num(v) == null ? '—' : (d ? v.toFixed(d) : String(Math.round(v))));
  const ago = (iso) => {
    if (!iso) return '';
    const m = Math.round((Date.now() - new Date(iso)) / 60000);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago';
  };
  const COND = { 'clear-night': 'Clear', partlycloudy: 'Partly cloudy', sunny: 'Sunny', cloudy: 'Cloudy', rainy: 'Rain', pouring: 'Heavy rain',
    'lightning-rainy': 'Storms', lightning: 'Lightning', snowy: 'Snow', 'snowy-rainy': 'Sleet', fog: 'Fog', windy: 'Windy', hail: 'Hail' };
  const cond = (c) => COND[c] || String(c || '').replace(/-/g, ' ');
  const ON = new Set(['on', 'playing', 'open', 'heat', 'cool', 'home']);

  function spark(pts, color, minRange) {
    if (!pts || pts.length < 2) return '<svg class="sp"></svg>';
    const tt = pts.map((p) => +new Date(p[0])), v = pts.map((p) => p[1]);
    const t0 = Math.min(...tt), t1 = Math.max(...tt);
    let lo = Math.min(...v), hi = Math.max(...v);
    if (hi - lo < minRange) { const m = (hi + lo) / 2; lo = Math.max(0, m - minRange / 2); hi = lo + minRange; }
    const r = (hi - lo) || 1;
    const d = pts.map((p, i) => (i ? 'L' : 'M') + ((tt[i] - t0) / ((t1 - t0) || 1) * 300).toFixed(1) + ',' + (36 - (v[i] - lo) / r * 30).toFixed(1)).join(' ');
    return `<svg class="sp" viewBox="0 0 300 40" preserveAspectRatio="none"><path d="${d}" fill="none" stroke="${esc(color)}" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
  }

  const LABELS = { pm2_5: 'PM2.5', pm10: 'PM10', voc: 'VOC', no2: 'NO₂', co2: 'CO₂', hcho: 'HCHO', temperature: 'TEMP', humidity: 'HUMIDITY' };
  const RANGE = { pm2_5: 15, pm10: 20, voc: 1, no2: 10, co2: 300, hcho: 0.05, temperature: 4, humidity: 20 };

  const R = {
    air(t, hist) {
      const v = t.values || {};
      const bad = t.category && !['good', 'excellent', 'fair'].includes(String(t.category).toLowerCase());
      const metrics = Object.keys(LABELS).filter((k) => v[k] != null).slice(0, 6).map((k) => {
        const val = k === 'temperature' ? round(v[k]) + '°' : k === 'humidity' ? round(v[k]) + '%' : esc(v[k]);
        return `<div class="mt"><b>${val}</b><span>${LABELS[k]}</span></div>`;
      }).join('');
      const charts = Object.entries(hist || {}).slice(0, 2).map(([k, pts], i) =>
        `<div>${esc(LABELS[k] || k)} · 24h${spark(pts, i ? '#5C6166' : '#3F7A63', RANGE[k] || 1)}</div>`).join('');
      return `<p class="lab">${esc(t.title)}</p>
        <div style="display:flex;justify-content:space-between;align-items:center"><div class="aq ${bad ? 'bad' : ''}">${esc(t.category || '—')}</div>${t.outdoor_aqi != null ? `<span class="muted" style="font-size:13px">Outdoor AQI ${esc(t.outdoor_aqi)}</span>` : ''}</div>
        <div class="metrics">${metrics}</div>
        ${charts ? `<div class="charts">${charts}</div>` : ''}
        ${t.fan ? `<div class="sub">Purifier ${esc(t.fan)}${t.filter_life != null ? ` · filter ${esc(t.filter_life)}%` : ''}</div>` : ''}`;
    },
    climate(t) {
      const tg = num(t.target) != null ? round(t.target) + '°' : (num(t.low) != null && num(t.high) != null ? `${round(t.low)}–${round(t.high)}°` : '—');
      return `<p class="lab">${esc(t.title)}</p><div class="big">${num(t.current) != null ? round(t.current) + '°' : '—'}</div>
        <div class="sub">Set to <b>${tg}</b> · ${esc(String(t.action || t.mode || '').replace('_', ' '))}${num(t.humidity) != null ? ` · ${round(t.humidity)}% humidity` : ''}</div>`;
    },
    devices(t) {
      const rows = (t.items || []).map((x) => `<div class="room"><b><span class="dot ${ON.has(String(x.state)) ? 'on' : ''}"></span>${esc(x.label)}</b><span class="muted" style="font-size:14px">${x.state == null || x.state === 'unavailable' ? 'Offline' : esc(x.detail || x.state)}</span></div>`).join('');
      return `<p class="lab">${esc(t.title)}</p>${rows || '<div class="none">No devices</div>'}`;
    },
    sensors(t) {
      const rows = (t.items || []).map((x) => `<div class="room"><b>${esc(x.label)}</b><span class="muted" style="font-size:14px">${x.value == null ? '—' : esc(x.value)}${x.unit ? ' ' + esc(x.unit) : ''}</span></div>`).join('');
      return `<p class="lab">${esc(t.title)}</p>${rows}`;
    },
    irrigation(t) {
      const z = t.zones || [];
      return `<p class="lab">${esc(t.title)}</p><div class="zones">${z.map((x) => `<div class="z ${x.on ? 'on' : ''}">${esc(x.n)}</div>`).join('')}</div>
        <div class="sub">${z.some((x) => x.on) ? 'Watering now' : 'Idle'}${t.rain_sensor != null ? ' · ' + (t.rain_sensor ? 'Rain detected' : 'No rain detected') : ''}${Number(t.rain_delay) ? ` · rain delay ${esc(t.rain_delay)} d` : ''}</div>`;
    },
    network(t) {
      return `<p class="lab">${esc(t.title)}</p><div class="big">${t.up === false ? 'Down' : t.up ? 'Up' : '—'}</div>
        <div class="sub">${num(t.down_mbps) != null ? `↓ ${round(t.down_mbps)} Mbps` : ''}${num(t.up_mbps) != null ? ` · ↑ ${round(t.up_mbps)} Mbps` : ''}</div>`;
    },
  };

  function render(tile, summary) {
    const fn = tile && R[tile.type];
    if (!fn) return '';
    const hist = summary && summary.history ? summary.history[tile.id] : null;
    try { return fn(tile, hist); } catch (e) { return `<p class="lab">${esc(tile.title)}</p><div class="none">Could not show this card.</div>`; }
  }

  function weather(w, locale) {
    if (!w) return '';
    const unit = w.unit || '°';
    return `<div><div class="now">${round(w.temp)}${unit.startsWith('°') ? '°' : ''}</div><div class="muted">${esc(cond(w.cond))}${num(w.humidity) != null ? ' · ' + round(w.humidity) + '% humidity' : ''}</div></div>
      <div class="days">${(w.daily || []).slice(1, 5).map((f) => `<div class="dd"><b>${esc(new Date(f.d).toLocaleDateString(locale || undefined, { weekday: 'short' }))}</b><span>${round(f.hi)}°</span>${round(f.lo ?? f.hi)}°${f.rain ? `<br><span class="rain">${esc(f.rain)}% rain</span>` : ''}</div>`).join('')}</div>`;
  }

  function pets(list, images, fmtTime) {
    return (list || []).map((p) => {
      const slug = 'pet_' + String(p.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      const sg = (p.sightings || []).slice(-4).reverse();
      const t = fmtTime || ((d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
      return `<p class="lab">${esc(p.name)}</p><div class="pet">${p.has_photo && images && images[slug] ? `<div class="ph" style="background-image:url(/api/home/cam/${slug}?t=${encodeURIComponent(images[slug])})"></div>` : ''}<div><div style="font-size:19px;font-weight:600">${esc(p.status || '—')}</div><div class="hint">${sg.length ? sg.map((x) => esc(t(new Date(x.time))) + ' ' + esc(String(x.camera || '').toLowerCase())).join(' · ') : 'No sightings yet today'}${p.checked ? ' · checked ' + esc(t(new Date(p.checked))) : ''}</div></div></div>`;
    });
  }

  root.HubTiles = { render, weather, pets, spark, cond, ago, esc, ON };
})(typeof window !== 'undefined' ? window : globalThis);
