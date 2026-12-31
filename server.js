// Голос залу: шоу з капітанами команд, де переможця обирають глядачі.
// Запуск: node server.js   (потрібен лише Node.js 18 або новіший, пакети встановлювати не треба)
//
//   /              глядачі, без реєстрації
//   /screen        великий екран
//   /host?key=…    ведучий; пароль задає змінна HOST_KEY
//   /t/…           особисте посилання капітана, його показує сторінка ведучого
//
// Відео лежать поруч: intro.mp4 вступ на початку шоу, reklama.mp4 реклама перед виходом на сцену.
// Щоб замінити відео, покладіть інший файл із такою самою назвою.
'use strict';
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const zlib = require('zlib'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const KEY = (process.env.HOST_KEY || '').trim() || String(crypto.randomInt(100000, 1000000));
const TITLE = 'Голос залу';
const DATA = path.join(__dirname, 'data.json');
const MAX = { coaches: 8, people: 200, voters: 5000, photo: 900000, photos: 300 };

// Капітани, вписані одразу. Імена, колір і кількість змінюються на сторінці ведучого
const CAPTAINS = (process.env.CAPTAINS === undefined ? 'Влада, Надія, Іванка, Аліна' : process.env.CAPTAINS).split(',').map(s => s.trim()).filter(Boolean).slice(0, MAX.coaches);

// Кольори світла капітанів. Текст на них завжди чорний.
const GELS = ['#ff4b3e', '#5290ff', '#ffb91a', '#22d07c', '#ff72c0', '#2ed3f3', '#ff8b3d', '#ad86ff'];

/* ---------- стан шоу ---------- */
const rid = (n = 8) => { const a = 'abcdefghjkmnpqrstuvwxyz23456789'; let s = ''; for (const b of crypto.randomBytes(n)) s += a[b % a.length]; return s; };
const str = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const isId = v => typeof v === 'string' && /^[a-z0-9]{4,40}$/.test(v);
const isVoter = v => typeof v === 'string' && /^v[a-z0-9]{15,40}$/.test(v);

const blank = () => ({
  origin: rid(12), saved: 0, title: TITLE,
  mode: 'one',        // як зал оцінює одного учасника: 'one' одна кнопка, 'ten' оцінка 1–10
  // Посилання вписаних капітанів залежать лише від пароля, тому не міняються після перезапуску
  round: 1, coaches: CAPTAINS.map((name, i) => ({ id: 'cap' + (i + 1), name, gel: i, key: crypto.createHash('sha1').update(KEY + '|cap|' + i).digest('hex').slice(0, 12) })), people: [],
  ad: true,           // реклама перед кожним виходом на сцену
  intro: false,       // вступ уже показано
  res: {},            // результати цього раунду: id учасника → {n голосів, sum балів}
  live: null,         // що відбувається зараз: прослуховування або голосування
  scene: 'lobby',     // що показує екран, коли нічого не відбувається
  cut: [], winner: null
});
let S = blank();
let hist = [];                 // для «Скасувати»
const photos = new Map();      // id фото → {type, buf}

const P = id => S.people.find(p => p.id === id);
const C = id => S.coaches.find(c => c.id === id);
const inGame = p => !p.out && !!(p.team || S.res[p.id] || !S.coaches.length);
const okVote = (mode, ids, x) => mode === 'one' ? x === 1 : mode === 'ten' ? Number.isInteger(x) && x >= 1 && x <= 10 : ids.includes(x);
const value = (mode, r) => !r || !r.n ? 0 : mode === 'ten' ? Math.round(r.sum / r.n * 100) / 100 : r.n;

function tally(l) {
  const r = {};
  for (const id of l.ids) r[id] = { n: 0, sum: 0 };
  for (const k in l.v) { const x = l.v[k], id = l.mode === 'pick' ? x : l.ids[0]; if (r[id]) { r[id].n++; r[id].sum += l.mode === 'ten' ? x : 1; } }
  return r;
}
// Хто попереду в голосуванні «Хто кращий?». Кілька імен означають нічию.
function leaders(l) { const r = tally(l), m = Math.max(...l.ids.map(id => r[id].n)); return m ? l.ids.filter(id => r[id].n === m) : []; }
function ranking() {
  return S.people.filter(p => inGame(p) && S.res[p.id]).map(p => ({ id: p.id, v: value(S.mode, S.res[p.id]), n: S.res[p.id].n }))
    .sort((a, b) => b.v - a.v || b.n - a.n);
}

/* ---------- збереження ---------- */
let saveT = null;
function touch() { S.saved = Math.max(Date.now(), S.saved + 1); keep(); }
function keep() {
  if (saveT) return;
  saveT = setTimeout(() => {
    saveT = null;
    fs.writeFile(DATA + '.tmp', JSON.stringify(dump()), e => { if (!e) fs.rename(DATA + '.tmp', DATA, () => {}); });
  }, 3000);
}
function dump() {
  const ph = {};
  for (const p of S.people) if (p.photo && photos.has(p.photo)) { const f = photos.get(p.photo); ph[p.photo] = 'data:' + f.type + ';base64,' + f.buf.toString('base64'); }
  return { app: 'golos', state: S, photos: ph };
}
function addPhoto(data) {
  const m = /^data:image\/[a-z]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(data || '')); if (!m) return '';
  const buf = Buffer.from(m[1], 'base64');
  const type = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : buf.toString('latin1', 1, 4) === 'PNG' ? 'image/png' : buf.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp' : '';
  if (!type || buf.length > MAX.photo) return '';
  const id = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
  if (!photos.has(id) && photos.size >= MAX.photos) for (const k of photos.keys()) if (!S.people.some(p => p.photo === k)) photos.delete(k);
  photos.set(id, { type, buf });
  return id;
}
// Приймає збережене шоу лише в правильному вигляді, щоб зіпсований файл не зламав сервер.
function clean(o) {
  if (!o || typeof o !== 'object' || !Array.isArray(o.coaches) || !Array.isArray(o.people)) return null;
  const s = blank(), num = (v, a, b) => Math.min(b, Math.max(a, Math.floor(+v) || a));
  if (isId(o.origin)) s.origin = o.origin;
  s.saved = num(o.saved, 1, 9e15); s.title = str(o.title, 60) || TITLE; s.mode = o.mode === 'ten' ? 'ten' : 'one';
  s.round = num(o.round, 1, 99); s.ad = o.ad !== false; s.intro = !!o.intro;
  s.coaches = o.coaches.filter(c => c && isId(c.id)).slice(0, MAX.coaches).map((c, i) => ({ id: c.id, name: str(c.name, 40) || 'Капітан ' + (i + 1), gel: num(c.gel, 0, GELS.length - 1), key: isId(c.key) ? c.key : rid(10) }));
  const coach = id => s.coaches.some(c => c.id === id), man = id => s.people.some(p => p.id === id);
  s.people = o.people.filter(p => p && isId(p.id)).slice(0, MAX.people).map(p => ({ id: p.id, name: str(p.name, 60) || 'Учасник', note: str(p.note, 80), team: coach(p.team) ? p.team : null, out: num(p.out, 0, 99), photo: isId(p.photo) ? p.photo : '' }));
  for (const [k, r] of Object.entries(o.res || {})) if (man(k) && r) s.res[k] = { n: num(r.n, 0, 1e6), sum: num(r.sum, 0, 1e7) };
  if (['lobby', 'teams', 'table', 'winner', 'live'].includes(o.scene)) s.scene = o.scene;
  if (man(o.winner)) s.winner = o.winner;
  if (Array.isArray(o.cut)) s.cut = o.cut.filter(man);
  const l = o.live;
  if (l && isId(l.id) && l.k === 'aud' && man(l.pid)) s.live = { k: 'aud', id: l.id, pid: l.pid, on: (Array.isArray(l.on) ? l.on : []).filter(coach), st: l.st === 'done' ? 'done' : 'open', got: coach(l.got) ? l.got : null };
  if (l && isId(l.id) && l.k === 'vote' && Array.isArray(l.ids)) {
    const ids = [...new Set(l.ids)].filter(man), mode = ids.length > 1 ? 'pick' : l.mode === 'ten' ? 'ten' : 'one', v = {};
    for (const [k, x] of Object.entries(l.v || {})) if (isVoter(k) && okVote(mode, ids, x)) v[k] = x;
    if (ids.length) s.live = { k: 'vote', id: l.id, ids, mode, st: ['ready', 'open', 'closed', 'shown'].includes(l.st) ? l.st : 'ready', v };
  }
  if (s.scene === 'live' && !s.live) s.scene = 'lobby';
  if (s.scene === 'winner' && !s.winner) s.scene = 'lobby';
  return s;
}
try {
  const j = JSON.parse(fs.readFileSync(DATA, 'utf8')), s = clean(j.state);
  if (s) { S = s; for (const k in j.photos || {}) addPhoto(j.photos[k]); }
} catch (e) { /* файлу ще немає */ }

/* ---------- відео на великому екрані ---------- */
const VIDEO = { intro: /^(intro|vstup|вступ) ?(\(\d+\))?\.(mp4|m4v|webm)$/i, ad: /^(reklama|реклама) ?(\(\d+\))?\.(mp4|m4v|webm)$/i };
const videos = {};             // intro і ad: {full, size, type, dur, id}
for (const dir of ['', 'media', 'video']) {
  let list = []; try { list = fs.readdirSync(path.join(__dirname, dir)); } catch (e) { continue; }
  for (const f of list) for (const k in VIDEO) {
    if (videos[k] || !VIDEO[k].test(f.normalize('NFC'))) continue;
    try {
      const full = path.join(__dirname, dir, f), b = fs.readFileSync(full), i = b.indexOf('mvhd'); if (b.length < 1000) continue;
      let dur = 60; if (i > 0) dur = b[i + 4] ? Number(b.readBigUInt64BE(i + 28)) / b.readUInt32BE(i + 24) : b.readUInt32BE(i + 20) / b.readUInt32BE(i + 16);   // тривалість записана в самому файлі
      videos[k] = { full, size: b.length, type: /webm$/i.test(f) ? 'video/webm' : 'video/mp4', dur: dur > 0 && dur < 3600 ? dur : 60, id: crypto.createHash('sha1').update(b).digest('hex').slice(0, 14) };
    } catch (e) { console.error('Не вдалося прочитати відео ' + f + ': ' + e.message); }
  }
}
const screens = new Map();     // відкриті великі екрани: id → {t, on звук увімкнено, got скільки відео завантажено, bad}
let clip = null, clipT = null; // відео, яке йде зараз: {id, k, who кого показати після нього}. Поки воно йде, телефони чекають
function roll(k, who) {
  cut(); if (!videos[k] || !screens.size) return false;
  clip = { id: rid(), k, who: who || '' }; clipT = setTimeout(() => { if (cut()) push(true); }, (videos[k].dur + 5) * 1000); clipT.unref(); return true;   // екран сам каже, що відео скінчилось; таймер лише про запас
}
function cut() { clearTimeout(clipT); const was = clip; clip = null; return !!was; }

/* ---------- дії ведучого ---------- */
class Oops extends Error {}
const oops = t => { throw new Oops(t); };
const settle = () => { const l = S.live; if (l && l.k === 'vote' && l.st === 'open') finish(l); };
function finish(l) {
  l.st = 'closed'; if (l.mode === 'pick') return;
  const id = l.ids[0], r = tally(l)[id]; if (r.n || !S.res[id]) S.res[id] = r;   // порожнє повторне голосування не стирає старий результат
}
const vote = () => { const l = S.live; if (!l || l.k !== 'vote') oops('Зараз нема кого показувати: спершу випустіть когось на сцену'); return l; };

// Кожна дія повертає опис для кнопки «Скасувати» або порожній рядок, якщо скасовувати нічого.
const ACT = {
  title(j) { S.title = str(j.v, 60) || TITLE; return 'нова назва'; },
  coachAdd(j) {
    const name = str(j.name, 40); if (!name) oops('Впишіть ім’я капітана');
    if (S.coaches.length >= MAX.coaches) oops('Капітанів може бути до ' + MAX.coaches);
    let gel = 0; while (S.coaches.some(c => c.gel === gel)) gel++;
    S.coaches.push({ id: rid(), name, gel, key: rid(10) }); return 'новий капітан ' + name;
  },
  coachSet(j) {
    const c = C(j.id); if (!c) oops('Цього капітана вже немає');
    if (j.name !== undefined) c.name = str(j.name, 40) || c.name;
    if (Number.isInteger(j.gel) && GELS[j.gel]) { const o = S.coaches.find(x => x.gel === j.gel); if (o) o.gel = c.gel; c.gel = j.gel; }
    return 'зміни в капітана ' + c.name;
  },
  coachDel(j) {
    const c = C(j.id); if (!c) return '';
    S.coaches = S.coaches.filter(x => x !== c);
    for (const p of S.people) if (p.team === c.id) p.team = null;
    if (S.live && S.live.k === 'aud') { S.live.on = S.live.on.filter(x => x !== c.id); if (S.live.got === c.id) S.live.got = null; }
    return 'видалення капітана ' + c.name;
  },
  add(j) {
    const names = (Array.isArray(j.names) ? j.names : []).map(n => str(n, 60)).filter(Boolean);
    if (!names.length) oops('Впишіть ім’я учасника');
    if (S.people.length + names.length > MAX.people) oops('Учасників може бути до ' + MAX.people);
    for (const name of names) S.people.push({ id: rid(), name, note: '', team: C(j.team) ? j.team : null, out: 0, photo: '' });
    return names.length > 1 ? 'нові учасники, ' + names.length : 'новий учасник ' + names[0];
  },
  set(j) {
    const p = P(j.id); if (!p) oops('Цього учасника вже немає');
    if (j.name !== undefined) p.name = str(j.name, 60) || p.name;
    if (j.note !== undefined) p.note = str(j.note, 80);
    if (j.team !== undefined) p.team = C(j.team) ? j.team : null;
    if (j.photo === '') p.photo = '';
    return 'зміни, ' + p.name;
  },
  del(j) {
    const p = P(j.id); if (!p) return '';
    S.people = S.people.filter(x => x !== p); delete S.res[p.id];
    if (S.winner === p.id) { S.winner = null; if (S.scene === 'winner') S.scene = 'teams'; }
    if (S.live && (S.live.pid === p.id || (S.live.ids || []).includes(p.id))) { S.live = null; S.scene = 'teams'; }
    return 'видалення, ' + p.name;
  },
  mode(j) {
    if (Object.keys(S.res).length || (S.live && S.live.k === 'vote' && S.live.st !== 'ready')) oops('У цьому раунді вже голосували. Змінити спосіб можна з наступного раунду');
    S.mode = j.v === 'ten' ? 'ten' : 'one';
    if (S.live && S.live.k === 'vote' && S.live.mode !== 'pick') S.live.mode = S.mode;
    return '';
  },
  // Випустити на сцену: без команди → натискають капітани, у команді → голосує зал, кілька людей → «Хто кращий?»
  stage(j) {
    const ids = [...new Set(Array.isArray(j.ids) ? j.ids : [])].filter(P); if (!ids.length) oops('Оберіть, хто йде на сцену');
    settle(); const p = P(ids[0]); S.cut = []; S.scene = 'live';
    if (ids.length === 1 && !p.team && !j.vote && S.coaches.length) S.live = { k: 'aud', id: rid(), pid: p.id, on: [], st: 'open', got: null };
    else S.live = { k: 'vote', id: rid(), ids, mode: ids.length > 1 ? 'pick' : S.mode, st: 'ready', v: {} };
    if (S.ad && ids.length === 1) roll('ad', p.name); else cut();
    return 'вихід на сцену' + (ids.length > 1 ? '' : ', ' + p.name);
  },
  lamp(j) {
    const l = S.live; if (!l || l.k !== 'aud' || l.st !== 'open' || !C(j.id)) return '';
    l.on = l.on.includes(j.id) ? l.on.filter(x => x !== j.id) : [...l.on, j.id]; return '';
  },
  take(j) {
    const l = S.live; if (!l || l.k !== 'aud') oops('Прослуховування вже завершено');
    const c = C(j.id), p = P(l.pid); l.st = 'done'; l.got = c ? c.id : null; p.team = c ? c.id : null;
    return 'вибір команди, ' + p.name;
  },
  intro() {
    if (S.live && S.live.st === 'open' && S.live.k === 'vote') oops('Спершу закрийте голосування'); if (!videos.intro) oops('Поруч із server.js немає файлу intro.mp4');
    if (!roll('intro')) oops('Великий екран не відкрито, тому відео нема де показати');
    S.intro = true; S.live = null; S.cut = []; S.scene = S.coaches.length ? 'teams' : 'lobby'; return 'вступне відео';
  },
  video() {
    if (S.live && S.live.st === 'open' && S.live.k === 'vote') oops('Спершу закрийте голосування'); if (!videos.ad) oops('Поруч із server.js немає файлу reklama.mp4');
    if (!roll('ad')) oops('Великий екран не відкрито, тому відео нема де показати'); return '';
  },
  skip() { cut(); return ''; },
  ad(j) { S.ad = !!j.v; return ''; },
  open() { cut(); const l = vote(); if (l.st !== 'ready') return ''; l.st = 'open'; return 'початок голосування'; },
  close() { const l = vote(); if (l.st !== 'open') return ''; finish(l); return 'кінець голосування'; },
  show() { const l = vote(); if (l.st === 'open') finish(l); if (l.st !== 'closed') return ''; l.st = 'shown'; return 'показ результату'; },
  scene(j) {
    if (S.live && S.live.k === 'vote' && S.live.st === 'open') oops('Спершу закрийте голосування');
    if (!['lobby', 'teams', 'table', 'winner'].includes(j.v) || (j.v === 'winner' && !P(S.winner))) return '';
    const had = S.live && (S.live.st === 'ready' || S.live.st === 'open'); S.live = null; S.scene = j.v; S.cut = []; return had ? 'повернення зі сцени' : '';
  },
  out(j) { const p = P(j.id); if (!p) return ''; p.out = j.v ? S.round : 0; return (j.v ? 'вибування, ' : 'повернення, ') + p.name; },
  // У голосуванні «Хто кращий?» лишається перший, решта вибуває
  drop() {
    const l = vote(), top = leaders(l); if (l.mode !== 'pick' || l.st === 'open') return '';
    if (top.length !== 1) oops('Нічия. Проголосуйте ще раз або оберіть вручну');
    S.cut = l.ids.filter(id => id !== top[0]); for (const id of S.cut) P(id).out = S.round;
    S.live = null; S.scene = 'teams'; return 'вибування після «Хто кращий?»';
  },
  round(j) {
    settle(); const pass = new Set(Array.isArray(j.pass) ? j.pass : []), all = S.people.filter(inGame);
    if (!all.some(p => pass.has(p.id))) oops('Позначте хоча б одного, хто йде далі');
    S.cut = all.filter(p => !pass.has(p.id)).map(p => p.id); for (const id of S.cut) P(id).out = S.round;
    S.round++; S.res = {}; S.live = null; S.scene = 'teams'; return 'кінець раунду ' + (S.round - 1);
  },
  win(j) { const p = P(j.id); if (!p) return ''; settle(); S.winner = p.id; S.live = null; S.scene = 'winner'; return 'перемога, ' + p.name; },
  again(j) {
    for (const p of S.people) { p.out = 0; if (j.teams) p.team = null; }
    cut(); S.intro = false; S.round = 1; S.res = {}; S.live = null; S.winner = null; S.cut = []; S.scene = 'lobby'; return 'початок спочатку';
  },
  wipe() { cut(); S = blank(); return 'стирання всього'; }
};
function host(j) {
  if (j.a === 'undo') {
    const h = hist.pop(); if (!h) return { ok: false, err: 'Скасовувати нічого' };
    const cur = S.live, saved = S.saved; cut(); S = JSON.parse(h.s); S.saved = saved;
    // Голоси й натискання, що надійшли після знімка, не губляться
    if (cur && S.live && cur.id === S.live.id) { if (cur.v) S.live.v = cur.v; if (cur.on) S.live.on = cur.on; }
    touch(); push(true); return { ok: true };
  }
  if (!Object.prototype.hasOwnProperty.call(ACT, j.a)) return { ok: false, err: 'Невідома дія' };
  const s = JSON.stringify(S), was = S.saved;
  try {
    const l = ACT[j.a](j);
    if (l) { hist.push({ l, s }); if (hist.length > 30) hist.shift(); }
    S.saved = Math.max(S.saved, was); touch(); push(true); return { ok: true };
  } catch (e) { S = JSON.parse(s); if (e instanceof Oops) return { ok: false, err: e.message }; console.error(e); return { ok: false, err: 'Не вийшло. Спробуйте ще раз' }; }
}

/* ---------- що бачить кожна роль ---------- */
const card = p => { const c = C(p.team); return { id: p.id, name: p.name, note: p.note, ph: p.photo, gel: c ? c.gel : -1, coach: c ? c.name : '' }; };
const seen = new Map();   // телефони глядачів, які були на зв'язку останні 10 хвилин
const hall = () => seen.size;
const VIEW = {
  viewer() {
    const l = S.live, o = { r: 'viewer', t: S.title }, w = S.scene === 'winner' && P(S.winner);
    if (clip) o.clip = 1; else if (w) o.win = card(w);
    else if (l && l.k === 'vote') o.vote = { id: l.id, st: l.st === 'shown' ? 'closed' : l.st, mode: l.mode, ppl: l.ids.map(id => card(P(id))) };
    else if (l) o.aud = { id: l.id, st: l.st, p: card(P(l.pid)) };
    return o;
  },
  coach(c) {
    const me = S.coaches.find(x => x.key === c.key), l = S.live; if (!me) return { r: 'coach', t: S.title, bad: true };
    const o = { r: 'coach', t: S.title, me: { name: me.name, gel: me.gel }, team: S.people.filter(p => p.team === me.id).map(p => ({ id: p.id, name: p.name, out: !!p.out })) };
    if (clip) o.clip = 1;
    else if (S.scene === 'winner' && P(S.winner)) o.win = card(P(S.winner));
    else if (l && l.k === 'aud') {
      const on = l.on.includes(me.id), p = P(l.pid);
      // Прослуховування сліпе: ім'я капітан бачить після натискання
      o.aud = { id: l.id, st: l.st, on, mine: l.got === me.id, name: on || l.st === 'done' ? p.name : '', to: l.got && C(l.got) ? C(l.got).name : '' };
    } else if (l) o.vote = { st: l.st, names: l.ids.map(id => P(id).name) };
    return o;
  },
  screen(c) {
    const l = S.live, o = {
      r: 'screen', t: S.title, sc: S.scene, rd: S.round, cut: S.cut, url: c.url, hall: hall(),
      vids: { intro: videos.intro ? videos.intro.id : '', ad: videos.ad ? videos.ad.id : '' }, clip: clip ? { id: clip.id, k: clip.k } : null,
      coaches: S.coaches.map(x => ({ id: x.id, name: x.name, gel: x.gel })), ppl: S.people.map(p => ({ ...card(p), team: p.team, out: p.out }))
    };
    if (S.scene === 'live' && l && l.k === 'aud') o.aud = { id: l.id, pid: l.pid, on: l.on, st: l.st, got: l.got };
    if (S.scene === 'live' && l && l.k === 'vote') o.vote = { id: l.id, ids: l.ids, mode: l.mode, st: l.st, total: Object.keys(l.v).length, res: l.st === 'shown' ? tally(l) : null };
    if (S.scene === 'table') { o.mode = S.mode; o.table = ranking(); }
    if (S.scene === 'winner') o.win = S.winner;
    return o;
  },
  host(c) {
    const l = S.live, h = hist[hist.length - 1];
    const o = { r: 'host', origin: S.origin, saved: S.saved, t: S.title, mode: S.mode, rd: S.round, sc: S.scene, url: c.url, hall: hall(), win: S.winner, undo: h ? h.l : '', res: S.res, rank: ranking(), ppl: S.people };
    o.clip = clip ? { k: clip.k, who: clip.who } : null; o.vids = { intro: !!videos.intro, ad: !!videos.ad }; o.ad = S.ad; o.intro = S.intro; o.scr = [...screens.values()].map(x => ({ on: x.on, got: x.got, bad: x.bad }));
    o.coaches = S.coaches.map(x => ({ ...x, on: [...clients].some(k => k.role === 'coach' && k.key === x.key) }));
    if (l && l.k === 'aud') o.aud = l;
    if (l && l.k === 'vote') o.vote = { id: l.id, ids: l.ids, mode: l.mode, st: l.st, total: Object.keys(l.v).length, res: tally(l), top: leaders(l) };
    return o;
  }
};
const clients = new Set();
function view(c, cache) {
  const k = c.role + '|' + (c.role === 'coach' ? c.key : c.role === 'viewer' ? '' : c.url);
  let s = cache[k]; if (!s) s = cache[k] = JSON.stringify(VIEW[c.role](c));
  const l = S.live;
  if (c.role === 'viewer' && l && l.k === 'vote' && l.v[c.vid] !== undefined) s = s.slice(0, -1) + ',"mine":' + JSON.stringify(l.v[c.vid]) + '}';
  return s;
}
let pushT = null;
// Натискання й дії ведучого летять одразу, голоси збираються пачками по 0,15 с
function push(now) {
  if (!now) { if (!pushT) pushT = setTimeout(() => push(true), 150); return; }
  clearTimeout(pushT); pushT = null;
  const cache = {};
  for (const c of clients) { const s = view(c, cache); if (s !== c.last) { c.last = s; c.res.write('data: ' + s + '\n\n'); } }
}
setInterval(() => {
  const t = Date.now(), n = seen.size;
  for (const c of clients) {
    if (c.res.writableLength > 1e6) { c.res.destroy(); continue; }
    if (c.role === 'viewer') seen.set(c.vid, t);
    c.res.write('event: p\ndata: 1\n\n');
  }
  for (const [k, x] of seen) if (t - x > 600000) seen.delete(k);
  let gone = 0; for (const [k, x] of screens) if (t - x.t > 45000) { screens.delete(k); gone++; }
  if (seen.size !== n || gone) push();
}, 20000).unref();

/* ---------- HTTP ---------- */
const nets = Object.entries(os.networkInterfaces()).flatMap(([n, a]) => (a || []).map(x => ({ n, ...x }))).filter(x => x.family === 'IPv4' && !x.internal);
const lan = nets.find(x => !/virtual|vmware|vethernet|docker|wsl|hyper-v|tailscale|zerotier/i.test(x.n)) || nets[0];
const HOME = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'http://' + (lan ? lan.address : 'localhost') + ':' + PORT).replace(/\/+$/, '');
const baseOf = req => { const h = req.headers.host || ''; return !h || /^(localhost|127\.|\[)/.test(h) ? HOME : (String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim()) + '://' + h; };
const cookie = req => { const m = /(?:^|;\s*)vid=([a-z0-9]+)/.exec(req.headers.cookie || ''); return m && isVoter(m[1]) ? m[1] : ''; };
const voter = (req, id) => cookie(req) || (isVoter(id) ? id : '');
const same = k => { const a = crypto.createHash('sha256').update(String(k || '')).digest(), b = crypto.createHash('sha256').update(KEY).digest(); return crypto.timingSafeEqual(a, b); };
const dec = s => { try { return decodeURIComponent(s || ''); } catch (e) { return ''; } };
const json = (res, o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
const body = (req, max) => new Promise((ok, no) => {
  let n = 0; const a = [];
  req.on('data', d => { n += d.length; if (n > max) { no(new Error('big')); req.destroy(); } else a.push(d); });
  req.on('end', () => { try { const j = JSON.parse(Buffer.concat(a).toString('utf8')); ok(j && typeof j === 'object' ? j : {}); } catch (e) { no(e); } });
  req.on('error', no);
});

const who = (req, u) => {
  const q = u.searchParams, role = q.get('role');
  if (role === 'host') return same(q.get('key')) ? { role, url: baseOf(req) } : null;
  if (role === 'screen') return { role, url: baseOf(req), sid: isId(q.get('sid')) ? q.get('sid') : '' };
  if (role === 'coach') return { role, key: q.get('c') || '' };
  const vid = voter(req, q.get('id')); return vid ? { role: 'viewer', vid } : null;
};
function events(req, res, u) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const c = who(req, u); if (!c) { res.end('data: {"no":true}\n\n'); return; }
  c.res = res; clients.add(c); req.socket.setNoDelay(true);
  const news = c.role === 'coach' || (c.role === 'viewer' && !seen.has(c.vid)); if (c.role === 'viewer') seen.set(c.vid, Date.now());
  c.last = view(c, {}); res.write('retry: 1500\ndata: ' + c.last + '\n\n'); if (news) push();
  const bye = () => { if (clients.delete(c)) { if (c.role === 'viewer') seen.set(c.vid, Date.now()); if (c.role === 'coach' || (c.role === 'screen' && ![...clients].some(x => x.sid === c.sid) && screens.delete(c.sid))) push(); } };
  req.on('close', bye); res.on('error', bye);
}

// Відео віддається шматками, щоб програвач міг починати одразу й перемотувати
function send(req, res, s) {
  const h = { 'Content-Type': s.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' }, m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || ''); let a = 0, b = s.size - 1, code = 200;
  if (m && (m[1] || m[2])) {
    if (m[1]) { a = +m[1]; if (m[2]) b = Math.min(b, +m[2]); } else a = Math.max(0, s.size - +m[2]);
    if (a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + s.size }); return res.end(); }
    code = 206; h['Content-Range'] = 'bytes ' + a + '-' + b + '/' + s.size;
  }
  h['Content-Length'] = b - a + 1; res.writeHead(code, h); if (req.method === 'HEAD') return res.end();
  const f = fs.createReadStream(s.full, { start: a, end: b }); f.on('error', () => res.destroy()); res.on('close', () => f.destroy()); f.pipe(res);
}
const POST = {
  // Великий екран розповідає, чи ввімкнено звук, чи завантажились відео і чи скінчилось те, що йшло
  async '/api/screen'(req, res) {
    const j = await body(req, 2000); if (!isId(j.sid)) return json(res, { ok: false });
    const o = screens.get(j.sid), x = { t: Date.now(), on: !!j.on, got: Math.max(0, Math.floor(+j.got) || 0), bad: str(j.bad, 80) }; if (o || screens.size < 50) screens.set(j.sid, x);
    if (clip && j.end === clip.id) { cut(); push(true); } else if (!o || o.on !== x.on || o.got !== x.got || o.bad !== x.bad) push();
    json(res, { ok: true });
  },
  async '/api/vote'(req, res) {
    const j = await body(req, 2000), vid = voter(req, j.id), l = S.live; if (!vid) return json(res, { ok: false, why: 'id' });
    if (!l || l.k !== 'vote' || l.id !== j.poll || l.st !== 'open') return json(res, { ok: false, why: 'closed' });
    if (j.v === 0) delete l.v[vid];
    else if (okVote(l.mode, l.ids, j.v) && (l.v[vid] !== undefined || Object.keys(l.v).length < MAX.voters)) l.v[vid] = j.v;
    else return json(res, { ok: false, why: 'bad' });
    touch(); push(); json(res, { ok: true, mine: l.v[vid] || 0 });
  },
  async '/api/turn'(req, res) {
    const j = await body(req, 2000), c = S.coaches.find(x => x.key === j.c), l = S.live;
    if (!c || clip || !l || l.k !== 'aud' || l.id !== j.aud || l.st !== 'open') return json(res, { ok: false });
    if (!l.on.includes(c.id)) { l.on.push(c.id); touch(); push(true); }
    json(res, { ok: true });
  },
  async '/api/host'(req, res) { json(res, host(await body(req, 200000))); },
  async '/api/photo'(req, res) {
    const j = await body(req, 1500000), id = addPhoto(j.data), p = P(j.id);
    if (!id) return json(res, { ok: false, err: 'Це фото не підходить. Візьміть JPG або PNG' });
    if (p) { p.photo = id; touch(); push(true); }
    json(res, { ok: true, id });
  },
  // Відновлення: саме після перезапуску сервера або з файлу, який обрав ведучий (force)
  async '/api/restore'(req, res) {
    const j = await body(req, 60e6), s = clean(j.state); if (!s) return json(res, { ok: false, err: 'Це не файл шоу' });
    if (!j.force && s.saved <= S.saved) return json(res, { ok: true, skip: true });
    if (j.force) { hist.push({ l: 'відкриття файлу', s: JSON.stringify(S) }); s.saved = Math.max(Date.now(), S.saved + 1); } else hist = [];
    S = s; for (const k in j.photos || {}) addPhoto(j.photos[k]);
    keep(); push(true); json(res, { ok: true, need: S.people.map(p => p.photo).filter(k => k && !photos.has(k)) });
  }
};

async function route(req, res) {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.method === 'POST') {
    if (!Object.prototype.hasOwnProperty.call(POST, p)) return json(res, { ok: false }, 404);
    if (p !== '/api/vote' && p !== '/api/turn' && p !== '/api/screen' && !same(dec(req.headers['x-key']))) return setTimeout(() => json(res, { ok: false, err: 'Пароль ведучого не підходить' }, 403), 400);
    try { await POST[p](req, res); } catch (e) { if (!(e instanceof SyntaxError) && e.message !== 'big') console.error(e); if (!res.headersSent && !res.destroyed) json(res, { ok: false, err: 'Запит не дійшов повністю. Спробуйте ще раз' }, 400); }
    return;
  }
  if (p === '/api/events') return events(req, res, u);
  if (p === '/api/state') { const c = who(req, u); if (!c) return json(res, { no: true }); if (c.role === 'viewer') seen.set(c.vid, Date.now()); res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(view(c, {})); }
  if (p === '/api/ping') { res.writeHead(204); return res.end(); }
  if (p === '/api/export') {
    if (!same(u.searchParams.get('key'))) return setTimeout(() => json(res, { ok: false }, 403), 400);
    if (u.searchParams.has('light')) return json(res, { state: S });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="data.json"' }); return res.end(JSON.stringify(dump()));
  }
  if (p.startsWith('/f/') && FONTS[p.slice(3)]) { res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=604800' }); return res.end(FONTS[p.slice(3)]); }
  if (p.startsWith('/v/')) { const s = Object.values(videos).find(x => x.id === p.slice(3)); if (!s) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); } return send(req, res, s); }
  if (p.startsWith('/photo/')) { const f = photos.get(p.slice(7)); if (!f) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end(); } res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'public, max-age=31536000, immutable' }); return res.end(f.buf); }
  const role = p === '/' ? 'viewer' : p === '/screen' ? 'screen' : p === '/host' ? 'host' : p === '/coach' || p.startsWith('/t/') ? 'coach' : '';
  if (!role) { res.writeHead(p === '/favicon.ico' ? 204 : 302, p === '/favicon.ico' ? {} : { Location: '/' }); return res.end(); }
  const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', Vary: 'Cookie, Accept-Encoding', 'Content-Security-Policy': "default-src 'self' 'unsafe-inline' data: blob:" };
  if (role === 'viewer' && !cookie(req)) h['Set-Cookie'] = 'vid=v' + rid(20) + '; Path=/; Max-Age=2592000; SameSite=Lax; HttpOnly' + (/^https/.test(req.headers['x-forwarded-proto'] || '') ? '; Secure' : '');
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''); if (gz) h['Content-Encoding'] = 'gzip';
  res.writeHead(200, h); res.end(req.method === 'HEAD' ? '' : gz ? PAGES[role].gz : PAGES[role].raw);
}
const server = http.createServer((req, res) => { route(req, res).catch(e => { console.error(e); if (!res.headersSent) res.writeHead(500); res.end(); }); });
server.keepAliveTimeout = 65000; server.headersTimeout = 66000;
process.on('uncaughtException', e => { if (e && e.code === 'EADDRINUSE') { console.error('Порт ' + PORT + ' уже зайнятий: закрийте інше вікно з цією програмою'); process.exit(1); } console.error(e); });
process.on('SIGTERM', () => { for (const c of clients) c.res.end(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); });

/* ---------- сторінки ---------- */
const CSS = String.raw`
@font-face{font-family:X;src:url(/f/xl.woff2) format("woff2");font-weight:700 900;font-display:swap;unicode-range:U+0-2FF,U+2000-20CF,U+2212}
@font-face{font-family:X;src:url(/f/xc.woff2) format("woff2");font-weight:700 900;font-display:swap;unicode-range:U+301,U+400-4FF,U+2116}
@font-face{font-family:T;src:url(/f/tl.woff2) format("woff2");font-weight:400 800;font-display:swap;unicode-range:U+0-2FF,U+2000-20CF,U+2212}
@font-face{font-family:T;src:url(/f/tc.woff2) format("woff2");font-weight:400 800;font-display:swap;unicode-range:U+301,U+400-4FF,U+2116}
/* Правило одне: чорне означає вимкнене світло, колір з'являється, коли хтось натиснув кнопку */
:root{--lamp:#fff1d6;--dim:#9a9ca6;--off:#5d606b;--rim:#34363f;--body:#17181d;--gc:#fff1d6}
*{box-sizing:border-box}
html{background:#000;-webkit-text-size-adjust:100%}
body{margin:0;background:#000;color:var(--lamp);font:500 17px/1.4 T,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;-webkit-tap-highlight-color:transparent}
h1,h2,h3,p,ul{margin:0;padding:0;font-weight:inherit}ul{list-style:none}
button,input,select,textarea{font:inherit;color:inherit}button{touch-action:manipulation;cursor:pointer;background:none;border:0;padding:0}button:disabled{cursor:default}
:focus-visible{outline:3px solid #fff;outline-offset:3px}
.x{font-family:X,Impact,"Arial Narrow",sans-serif;font-weight:900;line-height:.92;text-transform:uppercase;display:inline-block;font-variant-numeric:tabular-nums}
#say{position:fixed;left:16px;right:16px;bottom:calc(16px + env(safe-area-inset-bottom,0px));margin:auto;max-width:460px;background:var(--lamp);color:#000;font-weight:650;padding:14px 18px;border-radius:12px;text-align:center;transform:translateY(160%);transition:transform .25s;z-index:60;pointer-events:none}#say.on{transform:none}
#net{position:fixed;top:0;left:0;right:0;padding:calc(6px + env(safe-area-inset-top,0px)) 12px 6px;background:#ffb91a;color:#000;font-weight:650;font-size:15px;text-align:center;transform:translateY(-110%);transition:transform .25s,visibility .25s;visibility:hidden;z-index:70}#net.on{transform:none;visibility:visible}

/* ---------- телефони глядача і тренера ---------- */
.ph{position:relative;min-height:100vh;min-height:100dvh;max-width:560px;margin:auto;padding:calc(22px + env(safe-area-inset-top,0px)) 20px calc(20px + env(safe-area-inset-bottom,0px));display:grid;grid-template-rows:auto 1fr auto;justify-items:center;align-items:center;text-align:center;transition:color .2s}
.ph>*{position:relative}
.ph .top{width:100%;align-self:start}.ph .bot{width:100%;min-height:78px;display:grid;align-content:end;justify-items:center;row-gap:8px;color:var(--dim)}.ph .bot b{color:var(--lamp)}
.lead{font-size:20px;font-weight:650;color:var(--dim);margin-bottom:8px}.note{font-size:18px;color:var(--dim);margin-top:6px}
.tmn{margin-top:8px;font-weight:650}.tmn i{display:inline-block;width:12px;height:12px;border-radius:50%;background:var(--gc);margin-right:8px}
.face{width:96px;height:96px;object-fit:cover;border-radius:50%;margin-bottom:10px}.face.lg{width:min(52vw,240px);height:min(52vw,240px);margin-bottom:18px}
.mates{font-size:16px}
.ph .flood{position:fixed;top:0;left:0;right:0;bottom:0;background:var(--gc);clip-path:circle(0 at 50% 58%);transition:clip-path .5s cubic-bezier(.3,.7,.2,1)}
.on.ph{color:#000}.on.ph .flood{clip-path:circle(140% at 50% 58%)}.on.ph .bot,.on.ph .bot b,.on.ph .lead,.on.ph .note{color:#000}.on.ph .tmn i{background:#000}
.lnk{padding:8px 14px;text-decoration:underline;text-underline-offset:4px;font-weight:650}
/* Кнопка: лінза прожектора. Темна, поки світла нема; жевріє, коли можна натиснути */
.lw{position:relative;display:grid;place-items:center;margin:14px 0}.lw>i{position:absolute;top:-55%;left:-55%;right:-55%;bottom:-55%;border-radius:50%;background:radial-gradient(circle,var(--gc) 0 34%,transparent 69%);opacity:0;pointer-events:none}
.lens{position:relative;width:min(76vw,42vh,340px);height:min(76vw,42vh,340px);border-radius:50%;color:var(--off);display:grid;place-items:center;font-size:min(21vw,11.6vh,92px);
background:radial-gradient(circle,transparent 0 30%,rgba(0,0,0,.55) 71%),repeating-radial-gradient(circle,#1d1e24 0 5px,#111216 5px 10px);box-shadow:inset 0 0 0 3px #2b2d35,0 0 0 11px var(--body),0 0 0 13px var(--rim);transition:transform .12s,color .2s}
.lens .x{font-size:1em}
.hot .lens{color:#000;background:radial-gradient(circle,#fff 0,var(--gc) 46%,var(--gc) 100%);box-shadow:inset 0 0 0 3px rgba(0,0,0,.25),0 0 0 11px var(--body),0 0 0 15px var(--gc)}
.hot .lw>i{opacity:.75;animation:glow 1.3s ease-in-out infinite alternate}@keyframes glow{from{opacity:.3;transform:scale(.92)}to{opacity:.85;transform:scale(1.04)}}
.hot .lens:active{transform:scale(.94)}
.on .lens{color:#000;background:none;box-shadow:inset 0 0 0 9px #000;animation:hit .45s cubic-bezier(.2,1.6,.4,1)}@keyframes hit{from{transform:scale(.88)}}
.won .mid{animation:hit .7s cubic-bezier(.2,1.5,.4,1)}.won .lead{font-size:34px;font-weight:800}
/* Оцінка 1–10: рівень світла */
.meter{width:100%;height:100%;min-height:400px;display:grid;grid-auto-rows:1fr;row-gap:5px;padding:14px 0}
.meter button{border-radius:8px;background:var(--body);box-shadow:inset 0 0 0 2px var(--rim);color:var(--dim);font-size:min(5.4vh,40px);line-height:1;transition:background .15s,color .15s}
.meter .on{background:var(--gc);box-shadow:none;color:#000}.off .meter button:not(.on){color:var(--off)}
.off .meter .on{opacity:.55}
.picks{width:100%;display:grid;row-gap:10px;padding:14px 0;align-self:center}
.picks button{border-radius:14px;background:var(--body);box-shadow:inset 0 0 0 2px var(--gc);color:var(--gc);padding:10px 14px;transition:background .18s,color .18s,opacity .2s}
.picks small{display:block;font-size:15px;font-weight:650;margin-top:4px;color:var(--dim)}
.picks .on{background:var(--gc);color:#000}.picks .on small{color:#000}.has .picks button:not(.on){opacity:.45}.off .picks button:not(.on){opacity:.6}
@media(max-height:620px){.ph{padding-top:14px;padding-bottom:12px}.lead,.note{font-size:16px}.lens{width:min(76vw,37vh);height:min(76vw,37vh);font-size:10.4vh}.ph .bot{min-height:56px;font-size:16px}}
body:not([data-role=host]){overflow-x:hidden;overscroll-behavior:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
@media(max-width:720px){.ph{overflow:hidden}}
/* ---------- великий екран ---------- */
.st{position:fixed;top:0;left:0;right:0;bottom:0;overflow:hidden;background:#000;font-size:3.4vh;line-height:1.2}
#bm,#pt,#sc,#fl,#rig{position:absolute;top:0;left:0;width:100%;height:100%}#pt,#fl,#rig{pointer-events:none}#fl{opacity:0}
.truss{height:1.5vh;border-bottom:.35vh solid #26282f;background:repeating-linear-gradient(60deg,#1d1f25 0 .35vh,transparent .35vh 2vh)}
.lamp{position:absolute;top:1.1vh;height:12.5vh;transform-origin:50% 0}.lamp svg{height:100%;display:block}
.yo{fill:none;stroke:#30323a;stroke-width:3}.can{fill:#17181d;stroke:#3a3d47;stroke-width:1.6}.fin{stroke:#2a2c34;stroke-width:2}.len{fill:#2b2d35}
#go{position:absolute;left:50%;top:2.4vh;transform:translateX(-50%);white-space:nowrap;font-size:max(15px,2.3vh);font-weight:650;color:#000;background:var(--lamp);padding:.6em 1em;border-radius:.6em;z-index:5}#go.off{display:none}
#sc section{position:absolute;top:0;left:0;right:0;bottom:0;animation:in .5s}@keyframes in{from{opacity:0}}
#sc h1{line-height:0}#sc h1 .x{color:var(--off);transition:color .35s,text-shadow .35s}
#sc h2{position:absolute;top:14.5vh;left:4vw;font:900 7vh/1 X,sans-serif;text-transform:uppercase}
.hero{text-align:center}.hero p{margin-top:1.4vh;font-size:4.2vh;color:#d9d4c9}
.por{display:flex;justify-content:center}
.por img{-webkit-mask-image:radial-gradient(ellipse 50% 50% at 50% 48%,#000 45%,transparent 100%);mask-image:radial-gradient(ellipse 50% 50% at 50% 48%,#000 45%,transparent 100%);height:100%;width:auto;max-width:70vw;object-fit:cover;filter:grayscale(1) brightness(.42);transition:filter .5s}.pic h1{margin-top:-13vh;position:relative}
.lit .por img,.done .por img,.vote .por img,.win .por img{filter:none}
#sc .lit .hero h1 .x,#sc .done .hero h1 .x,#sc .is-ready h1 .x,#sc .is-open h1 .x,#sc .win.go h1 .x,#sc .lobby h1 .x{color:#fff;text-shadow:0 0 5vh rgba(255,241,214,.45)}
.aud .hero{position:absolute;left:0;right:0;top:15vh;height:55vh;display:grid;align-content:center;justify-items:center}
.thx{position:absolute;left:0;right:0;bottom:25vh;text-align:center;font-size:4.6vh}
.plates{position:absolute;left:4vw;right:4vw;bottom:3.4vh;height:20vh;display:grid;column-gap:1.6vw}
.plate{border-radius:1.6vh;box-shadow:inset 0 0 0 .35vh var(--rim);color:var(--off);display:grid;place-content:center;justify-items:center;text-align:center;overflow:hidden;position:relative;background:#000}
.plate:before{content:"";position:absolute;top:0;left:0;right:0;bottom:0;background:var(--gc);clip-path:circle(0 at 50% 0);transition:clip-path .45s cubic-bezier(.3,.7,.2,1)}.plate>*{position:relative}
.plate em{font-style:normal;font-weight:750;font-size:4vh;line-height:1;height:0;opacity:0;transition:height .3s,opacity .2s}
.plate.on{color:#000;box-shadow:0 0 9vh -1vh var(--gc)}.plate.on:before{clip-path:circle(150% at 50% 0)}.plate.on em{height:1.15em;opacity:1}
.full{position:absolute;top:0;left:0;right:0;bottom:0;background:var(--gc);color:#000;display:grid;align-content:center;justify-items:center;text-align:center;row-gap:3vh;animation:open .8s cubic-bezier(.4,0,.1,1)}#sc .full h1 .x{color:#000;text-shadow:none}.full p{font-size:7vh;font-weight:750;line-height:1.1}
.fp{height:38vh;width:38vh;object-fit:cover;border-radius:50%}
@keyframes open{from{clip-path:circle(0 at var(--ox) 88%)}to{clip-path:circle(160% at var(--ox) 88%)}}
.solo{position:absolute;left:0;right:0;top:15vh;height:62vh;display:grid;align-content:center;justify-items:center}
.duel{position:absolute;left:4vw;right:4vw;top:17vh;height:50vh;display:grid;align-items:end;text-align:center}.duel>div{display:grid;justify-items:center}.dp{height:24vh;width:24vh;object-fit:cover;border-radius:50%;margin-bottom:2vh}
.tag{margin-top:2.4vh;font-size:4.6vh;font-weight:700;color:#fff}.tag i{display:inline-block;width:.62em;height:.62em;border-radius:50%;background:var(--gc);margin-right:.4em}
.is-closed .tag{opacity:.5}
.join{position:absolute;right:3vw;bottom:3.4vh;display:grid;grid-auto-flow:column;column-gap:2.4vh;align-items:center;text-align:right}.join .qr{height:18vh;width:18vh;border-radius:1vh}.join b{display:block;font-size:4.4vh;font-weight:750}.join span{display:block;font-size:3vh;color:var(--dim);margin-top:.6vh}
.is-ready .join b{color:var(--dim)}
.du{position:relative}.ly{position:absolute;top:0;left:0;right:0;bottom:0}.da{color:var(--gc)}.li{background:var(--gc);color:#000}
.resu{display:grid;background:#000}.col .ly{display:grid;align-content:end;text-align:center;padding-bottom:7vh}.col .li{clip-path:inset(calc(100% - var(--v)) 0 0 0)}.col .ly>div{display:grid;grid-template-columns:minmax(0,1fr);justify-items:center;row-gap:1vh}.col p{font-size:4.2vh;font-weight:700}.col .nb{display:grid;place-content:center}.col .ct{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:92%}.col .nu{line-height:.8;margin-bottom:2vh}
.col .un{font-size:5.4vh;line-height:1;margin:-3vh 0 4vh}.col .un.av{margin:5.4vh 0 3vh}.col+.col{border-left:.7vh solid #000}
.tie:after{content:"Нічия";position:absolute;top:15vh;left:50%;transform:translateX(-50%);font:900 13vh/1 X,sans-serif;text-transform:uppercase;color:#000;background:#fff;padding:1.6vh 4vh 1.2vh;border-radius:2vh;animation:in .4s}
.tab .rows{position:absolute;left:4vw;right:4vw;top:24vh;display:grid;row-gap:0}.row{margin-bottom:1vh;border-radius:1vh;overflow:hidden;background:var(--body);transition:opacity .4s}.row .ly{display:grid;grid-template-columns:1fr auto;align-items:center;padding:.04em 1.6vw 0;line-height:1.2}.row .li{clip-path:inset(0 calc(100% - var(--v)) 0 0)}.row.wait{opacity:0}.row span{white-space:nowrap}
.teams .tcs{position:absolute;left:4vw;right:4vw;top:25vh;display:grid}.teams .tcs>div{text-align:center;padding:0 1vw}.teams h3{background:var(--gc);color:#000;border-radius:1.4vh;height:12.5vh;display:grid;place-content:center;text-align:center;line-height:0;margin-bottom:2vh}
.teams li{display:grid;place-content:center;line-height:0}.teams li .x{color:#fff}.teams li.out .x{color:#3d3f48}.teams li.cut .x{animation:die 1.3s var(--d) both}@keyframes die{0%{color:#fff}12%{color:#777}20%{color:#fff}34%{color:#666}42%{color:#ddd}100%{color:#3d3f48}}
.win{display:grid;align-content:center;justify-items:center;padding-top:8vh}.win .ov{font:900 10vh/1 X,sans-serif;text-transform:uppercase;color:var(--lamp);margin-bottom:1vh}.win>*{opacity:0}.win.go>*{opacity:1;animation:pop .8s cubic-bezier(.2,1.5,.4,1)}@keyframes pop{from{opacity:0;transform:scale(.7)}}
.lobby h1{position:absolute;left:4vw;top:15vh;height:58vh;width:52vw;display:grid;align-content:center}.gate{position:absolute;right:5vw;top:19vh;width:min(36vw,54vh);text-align:center}.gate .qr{width:100%;border-radius:1.6vh;display:block}.gate p{margin-top:2vh;font-weight:750;font-size:min(3.8vh,2.3vw);word-break:break-word;overflow-wrap:anywhere}
.cnt{position:absolute;left:4vw;bottom:20vh;font-size:4vh;font-weight:650}

/* відео на весь екран */
#vd{position:absolute;top:0;left:0;right:0;bottom:0;background:#000;opacity:0;visibility:hidden;transition:opacity .35s,visibility 0s .35s;z-index:4}#vd.on{opacity:1;visibility:visible;transition:opacity .12s}
#vd video{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:contain;visibility:hidden}#vd.on video.on{visibility:visible}
.seq .tcs>div{animation:cap .55s calc(.5s + var(--i)*.85s) cubic-bezier(.2,1.4,.4,1) backwards}@keyframes cap{from{opacity:0;transform:translateY(7vh) scale(.86)}}
/* ---------- ведучий ---------- */
.hs{max-width:1120px;margin:auto;padding:calc(10px + env(safe-area-inset-top,0px)) 16px calc(24px + env(safe-area-inset-bottom,0px))}
.t-air{padding-bottom:calc(var(--dock,120px) + 28px)}
.hd{display:grid;grid-template-columns:1fr auto;align-items:center;column-gap:12px;min-height:48px}.hd .x{font-size:26px;grid-row:1}.hd span{color:var(--dim);font-size:15px;grid-row:2;line-height:1.2}.hd .btn{grid-row:1/3;grid-column:2;max-width:200px}.hd small{max-width:172px;font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tabs{display:grid;grid-template-columns:1fr 1fr;margin:12px 0 18px;border-bottom:2px solid var(--rim)}.tabs button{padding:12px;font-weight:700;color:var(--dim);margin-bottom:-2px;border-bottom:4px solid transparent}.tabs [aria-pressed=true]{color:var(--lamp);border-color:var(--lamp)}
.btn{display:inline-grid;align-content:center;justify-items:center;min-height:44px;padding:9px 16px;border-radius:10px;font-weight:650;line-height:1.3;color:var(--lamp);background:#24262e;text-decoration:none;text-align:center;cursor:pointer;position:relative}.btn:active{transform:scale(.97)}.btn:disabled{opacity:.4}
.btn.go{background:var(--lamp);color:#000}.btn.warn{background:#ff4b3e;color:#000}.btn.gel{background:var(--gc);color:#000}.btn.sm{min-height:38px;padding:6px 12px;font-size:15px}.btn.ok{box-shadow:inset 0 0 0 2px #22d07c}.btn.wide{width:100%;padding:14px 16px;font-size:18px}.btn[aria-pressed=true]{background:var(--lamp);color:#000}
.btn input[type=file]{position:absolute;width:1px;height:1px;opacity:0}.btn:focus-within{outline:3px solid #fff;outline-offset:3px}
.bt{display:flex;flex-wrap:wrap;margin:8px -4px 0}.bt>*{margin:4px}
.ic{width:44px;height:44px;border-radius:10px;color:var(--dim);font-size:19px;flex:none}
.hint{color:var(--dim);font-size:16px}.url{word-break:break-word;overflow-wrap:anywhere;font-weight:650}
.hs input,.hs select,.login input{width:100%;min-height:44px;background:#000;border:2px solid var(--rim);border-radius:10px;padding:8px 12px;color:var(--lamp)}.hs input:focus,.hs select:focus,.login input:focus{border-color:var(--lamp);outline:0}.hs ::placeholder{color:#82848e;opacity:1}
.fld,.ed label:not(.btn){display:block;font-size:15px;color:var(--dim)}.fld input,.ed label:not(.btn) input,.ed select{margin-top:4px;font-size:17px;color:var(--lamp)}
.hs h2{font-size:21px;font-weight:750;margin-bottom:8px}.hs h3{font-size:17px;font-weight:700}
.team{border-left:6px solid var(--gc);padding:2px 0 4px 14px;margin-bottom:30px}.team.free{--gc:#34363f}
.tt{display:flex;align-items:center}.tt>*{margin-right:8px}.tt>:last-child{margin-right:0}.tt input{flex:1;min-width:0;font-weight:750;font-size:19px;border-color:transparent;padding-left:4px}.tt .btn{flex:none}.dot{width:30px;height:30px;border-radius:50%;background:var(--gc);flex:none}
.team li{border-top:1px solid #24262e}.team ul{margin-top:8px}.pr{width:100%;min-height:48px;display:flex;align-items:center;text-align:left}.pr>div{min-width:0;padding:6px 0}.pr b{font-weight:600;display:block;line-height:1.25}.pr small{display:block;color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px;line-height:1.3}.pr span{margin-left:auto;padding-left:10px;color:var(--dim);font-size:15px}.th{width:34px;height:34px;object-fit:cover;border-radius:50%;margin-right:10px;flex:none}
.ed{display:grid;row-gap:10px;padding:4px 0 16px}
.add{display:grid;grid-template-columns:1fr auto;column-gap:8px;margin-top:8px}.add.new{margin-bottom:30px}
.lk{display:grid;grid-template-columns:128px 1fr;column-gap:14px;align-items:center;margin:12px 0}.lk .qr{width:128px;border-radius:8px;display:block}.lk p{margin-bottom:8px;font-size:16px;line-height:1.3}
.box{margin-bottom:32px}.ln{display:flex;align-items:center;justify-content:space-between;margin:14px 0}.ln .btn{flex:none;margin-left:12px}.nx{margin:0}.nx p{color:var(--dim)}.nx b{color:var(--lamp)}
.rh{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:18px}.rh h2{margin:0 16px 0 0}
.seg{display:inline-grid;grid-auto-flow:column;background:#24262e;border-radius:10px;padding:3px}.seg button{min-height:38px;padding:4px 13px;border-radius:8px;font-weight:650;font-size:16px;color:var(--dim)}.seg [aria-pressed=true]{background:var(--lamp);color:#000}
.grp{margin-bottom:24px}.grp h3{padding-bottom:6px;border-bottom:2px solid var(--gc)}.grp:not([style]) h3{border-color:var(--rim);color:var(--dim)}.grp h3 i,.cut li i,.bulbs i{display:inline-block;width:13px;height:13px;border-radius:50%;background:var(--gc);margin-right:9px;flex:none}
.grp li{border-bottom:1px solid #24262e;padding:7px 0}.pp{display:flex;align-items:center}.pp>div{flex:1;min-width:0;padding-right:10px}.pp b,.chk b,.cut b{font-weight:650}.pp small{display:block;color:var(--dim);font-size:15px;line-height:1.2}.now b{color:#fff;text-decoration:underline;text-decoration-thickness:3px;text-underline-offset:5px}.gone{opacity:.7}
.chk,.cut li button{width:100%;min-height:46px;display:flex;align-items:center;text-align:left}.chk small,.cut li small{flex:none;color:var(--dim);margin-left:10px;font-size:15px}.chk i{width:24px;height:24px;border-radius:6px;border:2px solid var(--dim);margin-right:12px;flex:none}.chk[aria-pressed=true] i{background:var(--lamp);border-color:var(--lamp);box-shadow:inset 0 0 0 4px #000}
.cut ol{margin:10px 0 14px;padding:0;list-style:none}.cut li{border-bottom:1px solid #24262e}.cut li span{margin-left:auto;padding-left:10px;font-weight:650;color:var(--dim)}.cut li [aria-pressed=true] span{color:var(--lamp)}.cut li [aria-pressed=false] b{color:var(--dim)}.cut li [aria-pressed=false] i{background:none;box-shadow:inset 0 0 0 2px var(--rim)}
.ctl{display:flex;flex-wrap:wrap;align-items:center;margin-bottom:10px}.ctl .seg{margin:4px 14px 4px 0}.step{display:inline-flex;align-items:center;background:#24262e;border-radius:10px}.step button{width:44px;height:44px;font-size:24px;font-weight:700}.step b{min-width:26px;text-align:center;font-size:19px;font-weight:750}
.final{background:var(--body);border-radius:12px;padding:14px 16px}.final .btn{margin-top:10px}
.dock{position:fixed;left:0;right:0;bottom:0;background:var(--body);border-top:2px solid var(--rim);padding:14px 16px calc(14px + env(safe-area-inset-bottom,0px));max-height:72vh;overflow:auto;z-index:20;display:grid;grid-template-columns:minmax(0,1fr);row-gap:10px}.dock>*{max-width:560px;width:100%;justify-self:center}
.big{font-size:20px;font-weight:700;line-height:1.25}.live b{font:900 40px/1 X,sans-serif;font-variant-numeric:tabular-nums}
.chips{display:flex;flex-wrap:wrap;align-items:center}.chips span,.bulbs span{color:var(--dim);font-size:15px;margin-right:10px}.chips button,.bulbs button{min-height:40px;padding:6px 13px;border-radius:20px;box-shadow:inset 0 0 0 2px var(--rim);margin:3px 6px 3px 0;font-weight:600;font-size:16px}.chips [aria-pressed=true]{background:var(--lamp);color:#000;box-shadow:none}
.bulbs{display:flex;flex-wrap:wrap;align-items:center}.bulbs i{background:none;box-shadow:inset 0 0 0 2px var(--gc)}.bulbs [aria-pressed=true]{box-shadow:inset 0 0 0 2px var(--gc)}.bulbs [aria-pressed=true] i{background:var(--gc)}
.takes{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));grid-gap:8px}.takes .btn{min-height:58px;font-size:20px;font-weight:750}
.login{max-width:380px;margin:16vh auto 0;padding:20px;display:grid;row-gap:16px}.login h1{font-size:64px}
@media(max-width:520px){.tt{display:grid;grid-template-columns:30px 1fr auto;column-gap:8px}.tt>*{margin-right:0}.tt [data-a=qr]{grid-row:2;grid-column:2;justify-self:start;margin:0 0 6px 4px}}
@media(min-width:960px){.cast .cols{display:grid;grid-template-columns:1.15fr 1fr;column-gap:56px}.t-air{display:grid;grid-template-columns:1fr 400px;grid-template-rows:auto auto 1fr;column-gap:48px;padding-bottom:40px;min-height:100vh}.t-air .hd,.t-air .tabs{grid-column:1/3}.t-air .dock{position:sticky;top:16px;bottom:auto;align-self:start;border:0;border-radius:14px;padding:22px;max-height:calc(100vh - 32px)}}

.wrn{background:#ffb91a;color:#000;border-radius:10px;padding:10px 14px;font-weight:600;line-height:1.3;margin-bottom:14px}.air [data-k=st]{margin-bottom:14px}.adt{margin:-8px 0 16px;min-height:44px}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation-duration:.01s!important;animation-iteration-count:1!important;transition-duration:.01s!important}}
`;
const LIB = String.raw`
/* ---------- спільне для всіх сторінок ---------- */
var ROLE = document.body.getAttribute('data-role'), app = document.getElementById('app'), V = null;
var STILL = !!(window.matchMedia && matchMedia('(prefers-reduced-motion:reduce)').matches);
function $(s) { return document.querySelector(s); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function up(s) { return String(s || '').toLocaleUpperCase('uk'); }
function many(n, a, b, c) { var m = n % 100, d = n % 10; return m > 10 && m < 20 ? c : d === 1 ? a : d > 1 && d < 5 ? b : c; }
function gel(i) { return GELS[i] || '#fff1d6'; }
function gc(i) { return '--gc:' + gel(i); }
function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function put(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); return true; } catch (e) { return false; } }
function post(u, o, key) {
  var h = { 'Content-Type': 'application/json' }; if (key) h['x-key'] = encodeURIComponent(key);
  return fetch(u, { method: 'POST', headers: h, body: JSON.stringify(o), credentials: 'same-origin' }).then(function (r) { return r.json(); });
}
function score(mode, r) { return !r || !r.n ? 0 : mode === 'ten' ? Math.round(r.sum / r.n * 100) / 100 : r.n; }
function num(mode, v) { return mode === 'ten' ? String(Math.round(v * 100) / 100).replace('.', ',') : String(Math.round(v)); }
function face(p, cls) { return p.ph ? '<img class="' + cls + '" data-ph="' + esc(p.ph) + '" src="/photo/' + esc(p.ph) + '" alt="">' : ''; }

// Коротке повідомлення внизу екрана
var sayT = null;
function say(t) {
  var e = document.getElementById('say'); if (!e) { e = document.createElement('div'); e.id = 'say'; e.setAttribute('role', 'alert'); document.body.appendChild(e); }
  e.textContent = t; e.className = 'on'; clearTimeout(sayT); sayT = setTimeout(function () { e.className = ''; }, 4500);
}

// Оновлює сторінку на місці: кнопка під пальцем і поле, у якому пишуть, не зникають
function morph(el, html) { var t = document.createElement('template'); t.innerHTML = html; sync(el, t.content); }
function sync(a, b) {
  var keyed = {}, cur = a.firstChild, n, k, m;
  [].forEach.call(a.children, function (x) { var q = x.getAttribute('data-k'); if (q) keyed[q] = x; });
  [].slice.call(b.childNodes).forEach(function (n) {
    k = n.nodeType === 1 ? n.getAttribute('data-k') : null; m = null;
    if (k) { m = keyed[k] || null; if (m && m.nodeName !== n.nodeName) m = null; }
    else if (cur && cur.nodeName === n.nodeName && !(cur.nodeType === 1 && cur.getAttribute('data-k'))) m = cur;
    if (!m) { a.insertBefore(n, cur); return; }
    if (m === cur) cur = cur.nextSibling; else a.insertBefore(m, cur);
    patch(m, n);
  });
  while (cur) { n = cur.nextSibling; a.removeChild(cur); cur = n; }
}
function patch(m, n) {
  if (m.nodeType !== 1) { if (m.nodeValue !== n.nodeValue) m.nodeValue = n.nodeValue; return; }
  if (m.hasAttribute('data-own') && n.hasAttribute('data-own')) return;
  var i, x, ph = m.getAttribute('data-ph'), same = ph && ph === n.getAttribute('data-ph');
  for (i = m.attributes.length - 1; i >= 0; i--) { x = m.attributes[i].name; if (!n.hasAttribute(x) && !(same && x === 'data-n')) m.removeAttribute(x); }
  for (i = 0; i < n.attributes.length; i++) { x = n.attributes[i]; if (m.getAttribute(x.name) !== x.value && !(same && x.name === 'src')) m.setAttribute(x.name, x.value); }
  sync(m, n);
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(m.nodeName) && m !== document.activeElement && m.type !== 'file' && m.value !== n.value) m.value = n.value;
}
// Фото могло ще не повернутися на сервер після перезапуску: пробуємо ще раз
document.addEventListener('error', function (e) {
  var t = e.target, ph = t && t.getAttribute && t.getAttribute('data-ph'), n; if (!ph) return;
  n = +(t.getAttribute('data-n') || 0) + 1; if (n > 15) return; t.setAttribute('data-n', n);
  setTimeout(function () { if (t.getAttribute('data-ph') === ph) t.src = '/photo/' + ph + '?r=' + n; }, 1500);
}, true);

// Найбільший розмір, у якому ім'я влазить у рамку одним або двома рядками
var mc = document.createElement('canvas').getContext('2d');
function wid(s) { mc.font = '900 100px X,Impact,"Arial Narrow",sans-serif'; return mc.measureText(s).width / 100 || .01; }
function fit(s, w, h, max, lines) {
  s = up(s); max = max || 1e4; var W = s.split(' '), one = Math.min(w / wid(s), h / .92, max), best = { z: one, l: [s], h: .92 }, i, a, b, z, q;
  for (i = 1; i < W.length && lines !== 1; i++) {
    a = W.slice(0, i).join(' '); b = W.slice(i).join(' '); q = /[ДЦЩ,]/.test(a) || /[ЙЇЁҐ]/.test(b) ? 1.07 : .92; // хвостик Д і крапки Ї не мають зливатися
    z = Math.min(w / Math.max(wid(a), wid(b)), h / (2 * q), max); if (z > one * 1.2 && z > best.z) best = { z: z, l: [a, b], h: q };
  }
  best.z = Math.floor(best.z * .985); return best;
}
function big(s, w, h, max, lines) { var f = fit(s, w, h, max, lines); return '<span class="x" style="font-size:' + f.z + 'px;line-height:' + f.h + '">' + f.l.map(esc).join('<br>') + '</span>'; }

// Зв'язок: потік подій від сервера, а якщо він мовчить, звичайні запити. Сам відновлюється після сну телефона й перезапуску сервера
function link(qs, fn) {
  var es = null, last = Date.now(), opened = 0, got = false, bad = 0, hideT = null, dead = false;
  var bar = document.createElement('div'); bar.id = 'net'; bar.textContent = 'Немає зв’язку. Під’єднуємось…'; document.body.appendChild(bar);
  function take(s) {
    var o; try { o = JSON.parse(s); } catch (e) { return; }
    last = Date.now(); bad = 0; bar.className = ''; if (o.no) { dead = true; if (es) es.close(); } fn(o);
  }
  function close() { if (es) es.close(); es = null; }
  function open() {
    if (dead) return; close(); opened = Date.now(); got = false; if (!window.EventSource) return;
    es = new EventSource('/api/events?' + qs);
    es.onmessage = function (e) { got = true; take(e.data); };
    es.addEventListener('p', function () { got = true; last = Date.now(); bad = 0; bar.className = ''; });
    es.onerror = function () { got = false; if (!bad) bad = Date.now(); };
  }
  function poll() { fetch('/api/state?' + qs, { credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw 0; return r.text(); }).then(function (t) { if (!got) take(t); }).catch(function () { if (!bad) bad = Date.now(); }); }
  setInterval(function () {
    if (dead || document.hidden) return; var t = Date.now();
    if (!got && t - opened > 4000) poll();
    if ((!es || es.readyState === 2) && t - opened > 2500 || t - Math.max(last, opened) > 45000) open();
    if (bad && t - bad > 3000) bar.className = 'on';
  }, 1500);
  document.addEventListener('visibilitychange', function () {
    clearTimeout(hideT);
    if (document.hidden) { if (ROLE !== 'screen') hideT = setTimeout(close, 20000); }
    else if (!es || es.readyState === 2 || Date.now() - last > 22000) open();
  });
  open();
}

// Не давати екрану гаснути
var wl = null, wake = false;
function awake(on) {
  wake = on; if (!navigator.wakeLock) return;
  if (on && !document.hidden) { if (!wl) navigator.wakeLock.request('screen').then(function (l) { wl = l; l.addEventListener('release', function () { wl = null; }); }, function () {}); }
  else if (!on && wl) { wl.release(); wl = null; }
}
document.addEventListener('visibilitychange', function () { if (!document.hidden && wake) awake(true); });

// Перемальовує, коли завантажились шрифти або змінився розмір вікна
var rsT = null;
function redraw(fn) {
  window.addEventListener('resize', function () { clearTimeout(rsT); rsT = setTimeout(function () { if (V) fn(); }, 120); });
  if (document.fonts && document.fonts.load) Promise.all([document.fonts.load('900 40px X', 'Їґ'), document.fonts.load('900 40px X', 'A1')]).then(function () { if (V) fn(); }, function () {});
}

/* ---------- QR-код (байтовий режим, корекція M, версії 1–10) ---------- */
function qr(text) {
  var T = [0, [10, [16]], [16, [28]], [26, [44]], [18, [32, 32]], [24, [43, 43]], [16, [27, 27, 27, 27]], [18, [31, 31, 31, 31]], [22, [38, 38, 39, 39]], [22, [36, 36, 36, 37, 37]], [26, [43, 43, 43, 43, 44]]];
  var AL = [0, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  var D = unescape(encodeURIComponent(text)).split('').map(function (c) { return c.charCodeAt(0); }), v = 1, cap = 0, i, j, k, x, r, c;
  for (; v <= 10; v++) { cap = T[v][1].reduce(function (a, b) { return a + b; }, 0); if (D.length + (v < 10 ? 2 : 3) <= cap) break; }
  if (v > 10) return '';
  var bits = []; function add(q, n) { for (var t = n - 1; t >= 0; t--) bits.push(q >> t & 1); }
  add(4, 4); add(D.length, v < 10 ? 8 : 16); D.forEach(function (d) { add(d, 8); }); add(0, Math.min(4, cap * 8 - bits.length)); while (bits.length % 8) bits.push(0);
  var cw = []; for (i = 0; i < bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2)); for (k = 0; cw.length < cap; k++) cw.push(k % 2 ? 17 : 236);
  var EX = [], LG = []; for (x = 1, i = 0; i < 255; i++) { EX[i] = x; LG[x] = i; x <<= 1; if (x & 256) x ^= 285; } for (; i < 512; i++) EX[i] = EX[i - 255];
  function mul(a, b) { return a && b ? EX[LG[a] + LG[b]] : 0; }
  var ne = T[v][0], g = [1], ng; for (i = 0; i < ne; i++) { ng = []; for (j = 0; j <= g.length; j++) ng[j] = (g[j] || 0) ^ mul(g[j - 1] || 0, EX[i]); g = ng; }
  function ecc(b) { var q = b.slice(), a, t, f; for (a = 0; a < ne; a++) q.push(0); for (a = 0; a < b.length; a++) { f = q[a]; if (f) for (t = 0; t <= ne; t++) q[a + t] ^= mul(g[t], f); } return q.slice(b.length); }
  var bl = [], pos = 0, out = []; T[v][1].forEach(function (n) { var d = cw.slice(pos, pos + n); pos += n; bl.push([d, ecc(d)]); });
  for (i = 0; i < 50; i++) bl.forEach(function (b) { if (i < b[0].length) out.push(b[0][i]); }); for (i = 0; i < ne; i++) bl.forEach(function (b) { out.push(b[1][i]); });
  var n = 17 + 4 * v, m = [], F = []; for (i = 0; i < n; i++) { m.push(new Array(n).fill(0)); F.push(new Array(n).fill(0)); }
  function set(y, z, b) { if (y >= 0 && z >= 0 && y < n && z < n) { m[y][z] = b ? 1 : 0; F[y][z] = 1; } }
  [[0, 0], [0, n - 7], [n - 7, 0]].forEach(function (q) { for (var a = -1; a < 8; a++) for (var b = -1; b < 8; b++) { var e = Math.max(Math.abs(a - 3), Math.abs(b - 3)); set(q[0] + a, q[1] + b, e !== 2 && e < 4); } });
  for (i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  AL[v].forEach(function (a) { AL[v].forEach(function (b) { if (F[a][b] && (a === 6 || b === 6) && (a < 8 && b < 8 || a > n - 9 || b > n - 9)) return; for (var y = -2; y < 3; y++) for (var z = -2; z < 3; z++) set(a + y, b + z, Math.max(Math.abs(y), Math.abs(z)) !== 1); }); });
  function fmt(M, q) {
    var d = q, a, b; for (a = 0; a < 10; a++) d = d << 1 ^ (d >> 9) * 1335; b = (q << 10 | d) ^ 21522; function t(z) { return b >> z & 1; }
    function w(y, z, o) { M[y][z] = o; F[y][z] = 1; }
    for (a = 0; a < 6; a++) w(a, 8, t(a)); w(7, 8, t(6)); w(8, 8, t(7)); w(8, 7, t(8)); for (a = 9; a < 15; a++) w(8, 14 - a, t(a));
    for (a = 0; a < 8; a++) w(8, n - 1 - a, t(a)); for (a = 8; a < 15; a++) w(n - 15 + a, 8, t(a)); w(n - 8, 8, 1);
  }
  fmt(m, 0);
  if (v > 6) { r = v; for (i = 0; i < 12; i++) r = r << 1 ^ (r >> 11) * 7973; r = v << 12 | r; for (i = 0; i < 18; i++) { set(n - 11 + i % 3, Math.floor(i / 3), r >> i & 1); set(Math.floor(i / 3), n - 11 + i % 3, r >> i & 1); } }
  var up1 = true; k = 0; for (c = n - 1; c > 0; c -= 2) { if (c === 6) c = 5; for (i = 0; i < n; i++) { r = up1 ? n - 1 - i : i; for (j = 0; j < 2; j++) if (!F[r][c - j]) { m[r][c - j] = k < out.length * 8 ? out[k >> 3] >> 7 - k % 8 & 1 : 0; k++; } } up1 = !up1; }
  var MK = [function (y, z) { return (y + z) % 2; }, function (y) { return y % 2; }, function (y, z) { return z % 3; }, function (y, z) { return (y + z) % 3; }, function (y, z) { return (Math.floor(y / 2) + Math.floor(z / 3)) % 2; }, function (y, z) { return y * z % 2 + y * z % 3; }, function (y, z) { return (y * z % 2 + y * z % 3) % 2; }, function (y, z) { return ((y + z) % 2 + y * z % 3) % 2; }];
  function cost(M) {
    var s = 0, dark = 0, a, b, q, run, S1, d;
    for (d = 0; d < 2; d++) for (a = 0; a < n; a++) {
      S1 = ''; for (b = 0; b < n; b++) S1 += d ? M[b][a] : M[a][b];
      (S1.match(/0{5,}|1{5,}/g) || []).forEach(function (z) { s += z.length - 2; });
      for (b = 0; b < n - 10; b++) { run = S1.substr(b, 11); if (run === '10111010000' || run === '00001011101') s += 40; }
    }
    for (a = 0; a < n; a++) for (b = 0; b < n; b++) { q = M[a][b]; dark += q; if (a < n - 1 && b < n - 1 && q === M[a][b + 1] && q === M[a + 1][b] && q === M[a + 1][b + 1]) s += 3; }
    return s + Math.floor(Math.abs(dark / n / n * 20 - 10)) * 10;
  }
  var best = null, bc = 1e9; MK.forEach(function (f, q) { var M = m.map(function (row, y) { return row.map(function (b, z) { return F[y][z] ? b : b ^ (f(y, z) ? 0 : 1); }); }); fmt(M, q); var s = cost(M); if (s < bc) { bc = s; best = M; } });
  var d = ''; best.forEach(function (row, y) { for (var z = 0; z < n; z++) if (row[z]) { var s = z; while (z < n && row[z]) z++; d += 'M' + s + ' ' + y + 'h' + (z - s) + 'v1H' + s + 'z'; } });
  return '<svg class="qr" viewBox="-3 -3 ' + (n + 6) + ' ' + (n + 6) + '" shape-rendering="crispEdges" role="img" aria-label="QR-код з адресою"><path fill="#fff" d="M-3-3h' + (n + 6) + 'v' + (n + 6) + 'H-3z"/><path d="' + d + '"/></svg>';
}
var qrc = {}; function QR(t) { return qrc[t] || (qrc[t] = qr(t)); }
function wide() { return Math.min(document.documentElement.clientWidth, 560) - 40; }
function bare(u) { return String(u).replace(/^https?:\/\//, ''); }
`;
const JS = {
  viewer: String.raw`
/* ---------- глядач: одна кнопка ---------- */
var ID = get('golos-id'), pend = null, seq = 0;
if (!/^v[a-z0-9]{15,40}$/.test(ID || '')) { ID = 'v'; while (ID.length < 21) ID += Math.floor(Math.random() * 36).toString(36); put('golos-id', ID); }

function mine() { return pend && V.vote && pend.poll === V.vote.id ? pend.v : V.mine || 0; }
function send(v) {
  var q = V.vote, my; if (!q || q.st !== 'open') return;
  my = ++seq; pend = { poll: q.id, v: v }; if (v && navigator.vibrate) navigator.vibrate(40); awake(true); draw();
  (function go(n) {
    post('/api/vote', { poll: q.id, v: v, id: ID }).then(function (r) {
      if (my !== seq) return; pend = null;
      if (r.ok) V.mine = r.mine; else say(r.why === 'closed' ? 'Голосування вже закрите' : 'Голос не зарахувався. Оновіть сторінку');
      draw();
    }, function () {
      if (my !== seq) return; if (n < 5) return setTimeout(function () { if (my === seq) go(n + 1); }, 600 * n);
      pend = null; draw(); say('Немає зв’язку, голос не дійшов. Натисніть ще раз');
    });
  })(1);
}
function head(p, h) {
  var w = wide();
  return face(p, 'face') + '<h1>' + big(p.name, w, h - (p.ph ? 60 : 0), 150) + '</h1>' + (p.note ? '<p class="note">' + esc(p.note) + '</p>' : '') + (p.coach ? '<p class="tmn"><i></i>Команда: ' + esc(p.coach) + '</p>' : '');
}
function lens(t, a) { return '<div class="lw"><i></i><button class="lens"' + (a ? ' data-a="' + a + '"' : ' disabled') + '><span class="x">' + t + '</span></button></div>'; }
function page(cls, g, top, mid, bot) { return '<main class="ph ' + cls + '" style="' + gc(g) + '"><div class="flood"></div><div class="top">' + top + '</div>' + mid + '<div class="bot" role="status">' + bot + '</div></main>'; }

function draw() {
  var o = V, H = innerHeight, q = o.vote, p, me, st, h;
  if (!o || !o.r) return;
  if (o.clip) h = page('one', -1, '<h1>' + big('Увага на екран', wide(), H * .24, 120) + '</h1>', lens('Чекайте'), '<p>Не закривайте сторінку: кнопка засвітиться, коли почнеться голосування</p>');
  else if (o.win) h = page('one on won', o.win.gel, '<p class="lead">Перемога!</p>', '<div class="mid">' + face(o.win, 'face lg') + '<h1>' + big(o.win.name, wide(), H * .34) + '</h1></div>', '<p>' + (o.win.coach ? 'Команда: ' + esc(o.win.coach) : '') + '</p>');
  else if (!q) {
    h = o.aud && o.aud.st === 'open' ? page('one', -1, '<p class="lead">На сцені</p>' + head(o.aud.p, H * .24), lens('Чекайте'), '<p>Зараз свою кнопку натискають капітани</p>')
      : page('one', -1, '<h1>' + big(o.t, wide(), H * .24, 120) + '</h1>', lens('Чекайте'), '<p>Не закривайте сторінку: кнопка засвітиться, коли почнеться голосування</p>');
  } else {
    me = mine(); st = q.st; p = q.ppl[0];
    if (q.mode === 'one') {
      if (st === 'ready') h = page('one', p.gel, '<p class="lead">На сцені</p>' + head(p, H * .24), lens('Чекайте'), '<p>Кнопка засвітиться, коли почнеться голосування</p>');
      else if (st === 'open') h = page('one ' + (me ? 'on' : 'hot'), p.gel, head(p, H * .25), lens(me ? 'Голос є' : 'Голосую', me ? 'none' : 'one'),
        me ? '<p>Підніміть телефон, хай ваше світло бачать зі сцени</p><button class="lnk" data-a="zero">Забрати голос</button>' : '<p>Сподобалось? Натисніть</p>');
      else h = page('one', p.gel, head(p, H * .24), lens('Закрито'), '<p>' + (me ? 'Ваш голос зараховано. ' : '') + 'Результат дивіться на екрані</p>');
    } else if (q.mode === 'ten') {
      h = ''; for (var i = 10; i > 0; i--) h += '<button data-a="ten" data-v="' + i + '" class="' + (me >= i ? 'on' : '') + '" aria-pressed="' + (me === i) + '"' + (st === 'open' ? '' : ' disabled') + '><span class="x">' + i + '</span></button>';
      h = page('ten ' + (st === 'open' ? 'hot' : 'off') + (me ? ' has' : ''), p.gel, '<h1>' + big(p.name, wide(), 62, 62, 1) + '</h1>', '<div class="meter" role="group" aria-label="Оцінка від 1 до 10">' + h + '</div>',
        '<p>' + (st === 'ready' ? 'Оцінити можна буде після виступу' : st === 'open' ? (me ? 'Ваша оцінка ' + me + '. Її ще можна змінити' : 'Торкніться оцінки від 1 до 10') : (me ? 'Ваша оцінка ' + me + '. ' : '') + 'Результат дивіться на екрані') + '</p>');
    } else {
      var n = q.ppl.length, bh = Math.max(74, (H - 210) / n - 10);
      h = q.ppl.map(function (x) {
        return '<button data-k="' + x.id + '" data-a="pick" data-v="' + x.id + '" class="' + (me === x.id ? 'on' : '') + '" aria-pressed="' + (me === x.id) + '" style="' + gc(x.gel) + ';min-height:' + Math.floor(bh) + 'px"' + (st === 'open' ? '' : ' disabled') + '>' + big(x.name, wide() - 50, bh - 44, 96) + (x.coach ? '<small>Команда: ' + esc(x.coach) + '</small>' : '') + '</button>';
      }).join('');
      h = page('duo ' + (st === 'open' ? 'hot' : 'off') + (me ? ' has' : ''), -1, '<p class="lead">Хто кращий?</p>', '<div class="picks">' + h + '</div>',
        '<p>' + (st === 'ready' ? 'Обрати можна буде після виступів' : st === 'open' ? (me ? 'Голос зараховано. Його ще можна змінити' : 'Торкніться одного імені') : 'Голосування закрите. Результат дивіться на екрані') + '</p>');
    }
  }
  morph(app, h); if (!q || q.st === 'closed') awake(false);
}
app.addEventListener('click', function (e) {
  var b = e.target.closest('[data-a]'), a = b && b.getAttribute('data-a'); if (!b || b.disabled) return;
  if (a === 'one') send(1); else if (a === 'zero') send(0); else if (a === 'ten') send(+b.getAttribute('data-v')); else if (a === 'pick') send(b.getAttribute('data-v'));
});
link('role=viewer&id=' + ID, function (o) { V = o; document.title = o.t || document.title; draw(); });
redraw(draw);
`,
  coach: String.raw`
/* ---------- капітан: одна кнопка ---------- */
var KEY = decodeURIComponent((location.pathname.match(/^\/t\/([^/]+)/) || [])[1] || ''), sent = null;

function lens(t, a) { return '<div class="lw"><i></i><button class="lens"' + (a ? ' data-a="' + a + '"' : ' disabled') + '><span class="x">' + t + '</span></button></div>'; }
function page(cls, g, top, mid, bot) { return '<main class="ph one ' + cls + '" style="' + gc(g) + '"><div class="flood"></div><div class="top">' + top + '</div>' + mid + '<div class="bot" role="status">' + bot + '</div></main>'; }
function turn() {
  var id = V.aud && V.aud.id; if (!id || V.aud.st !== 'open') return;
  sent = id; if (navigator.vibrate) navigator.vibrate([60, 40, 160]); draw();
  (function go(n) {
    post('/api/turn', { c: KEY, aud: id }).then(function (r) { if (!r.ok && sent === id) { sent = null; draw(); } }, function () {
      if (sent !== id) return; if (n < 6) return setTimeout(function () { go(n + 1); }, 400 * n);
      sent = null; draw(); say('Немає зв’язку. Натисніть ще раз');
    });
  })(1);
}
function draw() {
  var o = V, w = wide(), H = innerHeight, h, a, top, on, left;
  if (!o || !o.r) return;
  if (o.bad) { morph(app, page('', -1, '<h1>' + big('Капітан', w, H * .2, 110) + '</h1>', lens('Чекайте'), '<p>' + (KEY ? 'Це посилання зараз не діє. Зачекайте хвилину або попросіть у ведучого нове' : 'Попросіть у ведучого своє особисте посилання') + '</p>')); return; }
  top = '<h1>' + big(o.me.name, w, H * .18, 110) + '</h1>'; a = o.aud;
  if (o.clip) h = page('', o.me.gel, top, lens('Чекайте'), '<p>Дивіться на екран. Кнопка засвітиться, щойно почнеться виступ</p>');
  else if (o.win) h = page('on won', o.win.gel, '<p class="lead">Перемога!</p>', '<div class="mid">' + face(o.win, 'face lg') + '<h1>' + big(o.win.name, w, H * .34) + '</h1></div>', '<p>' + (o.win.coach ? 'Команда: ' + esc(o.win.coach) : '') + '</p>');
  else if (a && a.st === 'open') {
    on = a.on || sent === a.id;
    h = page(on ? 'on' : 'hot', o.me.gel, top, lens('Беру!', on ? 'none' : 'turn'), on ? '<p>Ваше світло горить на екрані</p>' + (a.name ? '<p><b>' + esc(a.name) + '</b></p>' : '') : '<p>Хочете цей голос собі в команду? Натисніть</p>');
  } else if (a && a.mine) h = page('on', o.me.gel, '<p class="lead">У вашій команді</p>', '<div class="mid"><h1>' + big(a.name, w, H * .36) + '</h1></div>', '<p>Уже в команді: ' + o.team.filter(function (p) { return !p.out; }).length + '</p>');
  else {
    left = o.team.filter(function (p) { return !p.out; });
    h = page('', o.me.gel, top, lens('Чекайте'),
      (a ? '<p>' + esc(a.name) + (a.to ? ': команда ' + esc(a.to) : ': поки без команди') + '</p>' : o.vote ? '<p>Зал голосує: <b>' + o.vote.names.map(esc).join(', ') + '</b></p>' : '<p>Кнопка засвітиться, коли на сцену вийде новий голос</p>') +
      (left.length ? '<p class="mates">Ваша команда: ' + left.map(function (p) { return esc(p.name); }).join(', ') + '</p>' : ''));
  }
  morph(app, h);
}
app.addEventListener('click', function (e) { var b = e.target.closest('[data-a]'); awake(true); if (b && b.getAttribute('data-a') === 'turn') turn(); });
link('role=coach&c=' + encodeURIComponent(KEY), function (o) { V = o; if (o.aud && o.aud.on) sent = null; if (o.me) document.title = o.me.name; draw(); });
redraw(draw); awake(true);
`,
  screen: String.raw`
/* ---------- великий екран ---------- */
app.innerHTML = '<div class="st"><canvas id="bm"></canvas><canvas id="pt"></canvas><div id="rig"></div><div id="sc"></div><div id="fl"></div><div id="vd"><video id="v-intro" playsinline preload="auto"></video><video id="v-ad" playsinline preload="auto"></video></div><button id="go">Увімкнути звук і весь екран</button></div>';
var bm = $('#bm'), pt = $('#pt'), rigEl = $('#rig'), sc = $('#sc'), fl = $('#fl'), goB = $('#go');
var bg = bm.getContext('2d'), pg = pt.getContext('2d'), SW = 0, SH = 0, W = 0, H = 0, M = {}, K = {}, NC = 0;

/* --- світло: промені, вогники телефонів, конфеті --- */
var beams = {}, lamps = [], seat = { n: 0, list: [], rank: [] }, crowd = { a: 0, on: 0, x0: .03, x1: .97, col: '#dfe6ff', base: .5 }, bits = [], clock = 0, spr = {};
function rgb(h) { return [parseInt(h.substr(1, 2), 16), parseInt(h.substr(3, 2), 16), parseInt(h.substr(5, 2), 16)].join(','); }
function rnd(i) { var x = Math.sin(i * 127.1 + 11.7) * 43758.5453; return x - Math.floor(x); }
function size() {
  W = innerWidth; H = innerHeight;
  var d = Math.min(window.devicePixelRatio || 1, 1920 / Math.max(W, 1) > 1 ? 1.5 : 1); pt.width = Math.round(W * d); pt.height = Math.round(H * d); pg.setTransform(d, 0, 0, d, 0, 0);
}
// Світло рахується попіксельно в малій роздільності, а браузер розтягує його на весь екран: виходить м'який промінь у диму
var LR = null, NZ = new Float32Array(65536), DZ = new Float32Array(65536), LUT = new Float32Array(4097), IM = null, lit = 1, lin = {}, cost = 0, tick = 0;
function detail(w) { SW = w; SH = Math.round(w * 9 / 16); LR = new Float32Array(SW * SH * 3); bm.width = SW; bm.height = SH; IM = bg.createImageData(SW, SH); for (var i = 3, D = IM.data; i < D.length; i += 4) D[i] = 255; lit = 1; cost = 0; }
function mist() {
  detail(448); var i, x, y;
  function oct(p, k) { var g = [], n; for (n = 0; n < p * p; n++) g.push(rnd(n + k)); return function (x, y) { x *= p / 256; y *= p / 256; var a = Math.floor(x), b = Math.floor(y), u = x - a, v = y - b, c = (a + 1) % p, d = (b + 1) % p; u *= u * (3 - 2 * u); v *= v * (3 - 2 * v); return (g[b * p + a] * (1 - u) + g[b * p + c] * u) * (1 - v) + (g[d * p + a] * (1 - u) + g[d * p + c] * u) * v; }; }
  var A = oct(5, 1), B = oct(11, 300), C = oct(24, 900); for (y = 0; y < 256; y++) for (x = 0; x < 256; x++) { i = y << 8 | x; NZ[i] = .3 + 1.25 * (.5 * A(x, y) + .32 * B(x, y) + .18 * C(x, y)); DZ[i] = Math.random() - .5; }
  for (i = 0; i < 4097; i++) LUT[i] = 255 * Math.pow(1 - Math.exp(-i / 1024 * 1.5), 1 / 2.2);
}
function linear(h) { return lin[h] || (lin[h] = [1, 3, 5].map(function (i) { return Math.pow(parseInt(h.substr(i, 2), 16) / 255, 2.2); })); }
function shine(ox, oy, tx, ty, hw, c, a, now) {
  var Z = SW / 320, R0 = 30 * Z, r = c[0], g = c[1], b = c[2], m = (tx - ox) / Math.max(ty - oy, 1), k = (hw - 1.8 * Z) / Math.max(ty - oy, 1), len = SH * 1.04 - oy, s1 = now / 75 & 255, s2 = 255 - (now / 120 & 255), y, x, h, xc, v, I, w, u, p, n, i, x1, d, q, yy, y2, G = 320 / SW;
  for (y = Math.max(0, Math.ceil(oy)); y < SH; y++) {
    d = y - oy; v = d / len; h = 1.8 * Z + k * d; xc = ox + m * d; x = Math.max(0, Math.ceil(xc - h)); x1 = Math.min(SW - 1, Math.floor(xc + h));
    I = a * (.17 + 1.05 / (1 + 11 * v)) * Math.pow(1 - v, .8); w = a * 1.6 * Math.exp(-d / 7 / Z); w = w > .003 ? w : 0;
    yy = (y * G & 255) << 8; y2 = (y * G * 2 & 255) << 8;
    for (; x <= x1; x++) { u = (x - xc) / h; u *= u; p = (1 - u) * (1 - u) * (1 + u); q = I * p * (NZ[(x * G + s1 & 255) | yy] + NZ[(x * G + s2 & 255) | y2]) * .5; n = w * p * p; i = (y * SW + x) * 3; LR[i] += r * q + n; LR[i + 1] += g * q + n; LR[i + 2] += b * q + n; }
  }
  for (y = Math.max(0, Math.floor(oy - R0)); y < Math.min(SH, oy + R0); y++) for (x = Math.max(0, Math.floor(ox - R0)); x < Math.min(SW, ox + R0); x++) {
    d = Math.sqrt((x - ox) * (x - ox) + (y - oy) * (y - oy)); if (d > R0) continue; q = 1 - d / R0; q = q * q * q * .55 * a; n = d < 5 * Z ? (1 - d / 5 / Z) * 2.4 * a : 0; i = (y * SW + x) * 3; LR[i] += r * q + n; LR[i + 1] += g * q + n; LR[i + 2] += b * q + n;
  }
}
function develop() { var D = IM.data, z = Math.random() * 65536 | 0, i, j, n = SW * SH, v, e; for (i = 0, j = 0; i < n; i++, j += 3) { e = DZ[i + z & 65535]; v = LR[j] * 1024 | 0; D[i * 4] = LUT[v > 4096 ? 4096 : v] + e; v = LR[j + 1] * 1024 | 0; D[i * 4 + 1] = LUT[v > 4096 ? 4096 : v] + e; v = LR[j + 2] * 1024 | 0; D[i * 4 + 2] = LUT[v > 4096 ? 4096 : v] + e; } bg.putImageData(IM, 0, 0); }
function glow(c) {
  if (spr[c]) return spr[c]; var s = document.createElement('canvas'), g, q; s.width = s.height = 96; g = s.getContext('2d'); q = g.createRadialGradient(48, 48, 0, 48, 48, 48);
  q.addColorStop(0, '#fff'); q.addColorStop(.1, '#fff'); q.addColorStop(.17, 'rgba(' + rgb(c) + ',.75)'); q.addColorStop(.42, 'rgba(' + rgb(c) + ',.2)'); q.addColorStop(1, 'rgba(' + rgb(c) + ',0)'); g.fillStyle = q; g.fillRect(0, 0, 96, 96); return spr[c] = s;
}
// Куди світять прожектори. k ключ, i номер лампи, tx/ty ціль (0..1), c колір, a яскравість, w ширина, d затримка в секундах
function aim(list) {
  var t = performance.now(), keep = {};
  list.forEach(function (b) {
    keep[b.k] = 1; var o = beams[b.k] || (beams[b.k] = { a: 0, A: 0, f: 0, tx: b.tx, ty: b.ty, w: b.w });
    o.i = b.i; o.c = b.c; o.g = b; o.at = t + (b.d || 0) * 1000; if (o.a < .02) { o.tx = b.tx; o.ty = b.ty; o.w = b.w; if (lamps[b.i] && lamps[b.i].l < .02) lamps[b.i].r = angle(b.i, b.tx, b.ty); }
  });
  for (var k in beams) if (!keep[k]) { beams[k].g = null; beams[k].A = 0; }
}
function lampX(i) { return .04 + .92 * (i + .5) / Math.max(lamps.length, 1); }
function angle(i, tx, ty) { return Math.atan2((tx - lampX(i)) * W, (ty - .011) * H) * -57.2958; }
function seats(n) {
  if (seat.n === n) return; var rows = n < 16 ? 1 : n < 46 ? 2 : n < 100 ? 3 : n < 180 ? 4 : 5, sum = 0, left = n, r, i, c, L = [], q; seat.n = n;
  for (r = 0; r < rows; r++) sum += 1 + .3 * (rows - 1 - r);
  for (r = 0; r < rows; r++) { c = r === rows - 1 ? left : Math.round(n * (1 + .3 * (rows - 1 - r)) / sum); left -= c; for (i = 0; i < c; i++) L.push({ u: (i + .5 + (rnd(L.length * 3 + 5) - .5) * .8) / c, v: Math.max(0, Math.min(1, (rows > 1 ? r / (rows - 1) : .4) + (rnd(L.length * 7 + 1) - .5) * (rows > 1 ? .9 / (rows - 1) : .9))), z: .75 + rnd(L.length * 5 + 9) * .5, r: r }); }
  L.forEach(function (d, i) { q = seat.list[i]; d.a = q ? q.a : 0; d.x = q ? q.x : null; d.y = q ? q.y : null; d.p = q ? q.p : 0; }); seat.list = L;
  seat.rank = L.map(function (d, i) { return i; }).sort(function (a, b) { return rnd(a + 77) - rnd(b + 77); }); L.forEach(function (d, i) { L[seat.rank[i]].k = i; });
}
function confetti() { if (STILL) return; var c = GELS.concat(['#fff1d6', '#fff']); for (var i = 0; i < 260; i++) bits.push({ x: Math.random() * W, y: -Math.random() * H * 1.5 - 20, vy: H * (.16 + Math.random() * .2), vx: (Math.random() - .5) * W * .04, r: Math.random() * 6, vr: (Math.random() - .5) * 7, s: H * (.008 + Math.random() * .009), c: c[i % c.length], n: 3 }); }
function frame(now) {
  requestAnimationFrame(frame); var dt = Math.min(.06, (now - clock) / 1000), k, o, i, d, g, on, r, s, x, y, q; clock = now; if (clipId) return;   // під відео світло не рахуємо
  for (i = 0; i < lamps.length; i++) lamps[i].l = 0;
  for (k in beams) {
    o = beams[k]; if (o.g && now >= o.at) { if (!o.A && o.g.a > .5) o.f = STILL ? 0 : 1; o.A = o.g.a; }
    o.a += (o.A - o.a) * Math.min(1, dt * (o.A > o.a ? 16 : 6)); o.f *= Math.exp(-dt * 3.6); if (o.g) { r = Math.min(1, dt * 3.4); o.tx += (o.g.tx - o.tx) * r; o.ty += (o.g.ty - o.ty) * r; o.w += (o.g.w - o.w) * r; }
    if (!o.g && o.a < .004) { delete beams[k]; continue; }
    o.X = o.tx + (o.g && o.g.sway ? Math.sin(now / 2600 + o.i * 1.9) * o.g.sway : 0); d = lamps[o.i]; if (d && o.a > d.l) { d.l = o.a; d.c = o.c; d.tx = o.X; d.ty = o.ty; }
  }
  for (i = 0; i < lamps.length; i++) { d = lamps[i]; if (d.l > .01) d.r += (angle(i, d.tx, d.ty) - d.r) * Math.min(1, dt * 14); d.el.style.transform = 'translateX(-50%) rotate(' + d.r.toFixed(2) + 'deg)'; d.lens.style.fill = d.l > .06 ? d.c : ''; }
  on = 0; for (k in beams) if (beams[k].a > .004) on = 1;
  if ((on || lit) && (cost < 7 || ++tick % 2)) {
    q = performance.now(); LR.fill(0); for (k in beams) { o = beams[k]; d = lamps[o.i]; if (o.a <= .004 || !d) continue; r = d.r / 57.2958; shine((lampX(o.i) - Math.sin(r) * .1003 * H / W) * SW, (.011 + Math.cos(r) * .1003) * SH, o.X * SW, o.ty * SH, o.w * SW * .5, linear(o.c), o.a * (1 + o.f * 1.8), now); }
    develop(); lit = on; cost = cost ? cost * .94 + (performance.now() - q) * .06 : 4;   // слабкий комп'ютер: спершу кожен другий кадр, потім менше деталей
    if (cost > 14 && SW > 200) detail(Math.round(SW * .7));
  }
  pg.clearRect(0, 0, W, H);
  if (seat.list.length) {
    g = glow('#dfe6ff'); pg.globalCompositeOperation = 'lighter';
    for (i = 0; i < seat.list.length; i++) {
      d = seat.list[i]; on = d.k < crowd.on; r = crowd.a * (on ? 1 : crowd.base * (.7 + .3 * Math.sin(now / 700 + i * 2.4))); if (on && d.a < .5 && r > .9) d.p = 1; d.a += (r - d.a) * Math.min(1, dt * (r > d.a ? 9 : 5)); d.p *= Math.exp(-dt * 3);
      x = (crowd.x0 + (crowd.x1 - crowd.x0) * d.u) * W; y = H * (.83 + .135 * d.v); d.x = d.x == null ? x : d.x + (x - d.x) * Math.min(1, dt * 4); d.y = d.y == null ? y : d.y + (y - d.y) * Math.min(1, dt * 4);
      if (d.a < .01) continue; s = H * (.05 + .035 * d.v) * d.z * (on ? 1.15 : .62) * (1 + d.p * 1.6); x = d.x + (STILL ? 0 : Math.sin(now / 900 + d.r * 1.3 + d.u * 5) * H * .007 * (on ? 1 : .25)); pg.globalAlpha = Math.min(1, d.a); pg.drawImage(g, x - s / 2, d.y - s / 2, s, s);
    }
    pg.globalAlpha = 1; pg.globalCompositeOperation = 'source-over';
  }
  for (i = bits.length - 1; i >= 0; i--) { d = bits[i]; d.y += d.vy * dt; d.x += d.vx * dt + Math.sin(now / 500 + i) * .6; d.r += d.vr * dt; if (d.y > H + 30) { if (--d.n > 0 && V && V.sc === 'winner') { d.y = -20; d.x = Math.random() * W; } else { bits.splice(i, 1); continue; } } pg.save(); pg.translate(d.x, d.y); pg.rotate(d.r); pg.scale(1, Math.cos(d.r * 1.7)); pg.fillStyle = d.c; pg.fillRect(-d.s / 2, -d.s, d.s, d.s * 2); pg.restore(); }
}
function rig(n) {
  if (lamps.length === n) return; lamps = []; beams = {}; rigEl.innerHTML = '<div class="truss"></div>';
  for (var i = 0; i < n; i++) {
    var e = document.createElement('div'); e.className = 'lamp'; e.style.left = (4 + 92 * (i + .5) / n) + '%';
    e.innerHTML = '<svg viewBox="0 0 60 96"><path class="yo" d="M30 0v14M12 46V24q0-10 10-10h16q10 0 10 10v22"/><path class="can" d="M19 26h22l3 8 5 42H11l5-42z"/><path class="fin" d="M17 40h26M16 48h28M15 56h30"/><ellipse class="len" cx="30" cy="77" rx="20" ry="6"/></svg>';
    rigEl.appendChild(e); lamps.push({ el: e, lens: e.querySelector('.len'), r: 0, l: 0, tx: .5, ty: .5, c: '#fff' });
  }
}

/* --- звук --- */
var AC = null, bus = null, lastV = 0;
function sound() { if (AC) return; var A = window.AudioContext || window.webkitAudioContext; if (!A) return; AC = new A(); var c = AC.createDynamicsCompressor(), g = AC.createGain(); bus = AC.createGain(); bus.gain.value = .75; c.threshold.value = -14; c.ratio.value = 6; g.gain.value = 1.3; bus.connect(c); c.connect(g); g.connect(AC.destination); AC.resume(); }
function tone(f, t, d, v, ty, f2) { var o = AC.createOscillator(), g = AC.createGain(), n = AC.currentTime + .02 + t; o.type = ty || 'sine'; o.frequency.setValueAtTime(f, n); if (f2) o.frequency.exponentialRampToValueAtTime(f2, n + d); g.gain.setValueAtTime(0, n); g.gain.linearRampToValueAtTime(v, n + .008); g.gain.exponentialRampToValueAtTime(.0008, n + d); o.connect(g); g.connect(bus); o.start(n); o.stop(n + d + .05); }
var nb = null;
function hiss(t, d, v, f, ty, v2) { if (!nb) { nb = AC.createBuffer(1, AC.sampleRate * 2, AC.sampleRate); var a = nb.getChannelData(0); for (var i = 0; i < a.length; i++) a[i] = Math.random() * 2 - 1; } var s = AC.createBufferSource(), q = AC.createBiquadFilter(), g = AC.createGain(), n = AC.currentTime + .02 + t; s.buffer = nb; s.loop = true; q.type = ty || 'lowpass'; q.frequency.value = f; g.gain.setValueAtTime(Math.max(v, .0008), n); g.gain.exponentialRampToValueAtTime(v2 || .0008, n + d); s.connect(q); q.connect(g); g.connect(bus); s.start(n, Math.random()); s.stop(n + d + .02); }
var CH = [261.6, 329.6, 392, 523.3, 659.3, 784, 1046.5, 1318.5];
var FX = {
  // Важкий рубильник: клац, удар і нота. Кожен наступний капітан додає ноту до акорду
  lamp: function (k, t) { t = t || 0; hiss(t, .06, 1.2, 3200, 'bandpass'); tone(130, t, .38, 1.1, 'sine', 42); hiss(t + .02, .5, .25, 900); tone(CH[k % 8], t + .03, 1.9, .3, 'triangle'); tone(CH[k % 8] * 2, t + .03, 1.3, .1); },
  off: function () { hiss(0, .05, .9, 2200, 'bandpass'); tone(95, 0, .34, .9, 'sine', 38); tone(220, .02, .8, .22, 'triangle', 80); },
  stage: function () { tone(196, 0, 1, .24, 'triangle'); tone(293.7, .12, 1.2, .24, 'triangle'); },
  open: function () { tone(523.3, 0, .5, .28, 'triangle'); tone(784, .13, .9, .32, 'triangle'); },
  vote: function () { tone([1046.5, 1174.7, 1318.5, 1568, 1760][Math.floor(Math.random() * 5)], 0, .4, .14); },
  take: function () { [0, 1, 2, 3, 4].forEach(function (i) { tone(CH[i], i * .07, 2.2, .16, 'triangle'); }); tone(65.4, 0, 1.6, .5, 'sine'); hiss(0, 1.6, .08, 6000, 'highpass'); },
  roll: function (d) { for (var i = 0, n = d * 22; i < n; i++) { hiss(i / 22, .075, .4 + 1.5 * i / n, 300 + 420 * i / n); tone(92, i / 22, .06, .1 + .3 * i / n, 'sine', 60); } },
  rise: function (d) { tone(130, 0, d + .3, .12, 'sawtooth', 560); tone(65, 0, d + .3, .3, 'sine', 280); },
  hit: function () { tone(65.4, 0, 1.9, .6); tone(130, 0, .5, .4, 'sine', 50); [1, 2, 3, 4].forEach(function (i) { tone(CH[i], 0, 2.2, .13, 'triangle'); }); hiss(0, 1.9, .16, 5200, 'highpass'); },
  gone: function () { tone(330, 0, 1.2, .2, 'triangle', 196); tone(247, .1, 1.4, .18, 'triangle', 147); },
  win: function () { FX.hit(); [523.3, 659.3, 784, 1046.5].forEach(function (f, i) { tone(f, .35 + i * .16, .5, .2, 'triangle'); tone(f / 2, .35 + i * .16, .5, .1, 'sawtooth'); }); [523.3, 659.3, 784, 1046.5, 1318.5].forEach(function (f) { tone(f, 1.05, 3.6, .13, 'triangle'); }); tone(65.4, 1.05, 3.2, .5); hiss(1.05, 3.2, .16, 5000, 'highpass'); }
};
function fx(n, a, b) { if (AC && !(n === 'vote' && performance.now() - lastV < 45)) { if (n === 'vote') lastV = performance.now(); FX[n](a, b); } }

/* --- відео на весь екран: вступ і реклама --- */
var SID = 's', vd = $('#vd'), vv = { intro: $('#v-intro'), ad: $('#v-ad') }, vids = {}, wait = {}, clipId = '', clipK = '', over = '', clipT = null, loading = false, vbad = '', last = null;
while (SID.length < 16) SID += Math.floor(Math.random() * 36).toString(36);
// Капітани після вступу з'являються по одному: seq це мить, коли вступ скінчився, у секундах
var seq = 0; function CAP(i) { return .5 + i * .85; }
function report(x) { post('/api/screen', Object.assign({ sid: SID, on: !!AC, got: Object.keys(vids).length, bad: vbad }, x || {})).catch(function () { if (x) setTimeout(function () { report(x); }, 1200); }); }
// Відео завантажуються наперед, щоб слабкий інтернет не зіпсував вихід
function loadV() {
  if (loading || !last || !last.vids) return; ['intro', 'ad'].forEach(function (k) { if (last.vids[k] && !vv[k].getAttribute('src')) vv[k].src = '/v/' + last.vids[k]; });
  var k = ['intro', 'ad'].filter(function (x) { return last.vids[x] && vids[x] !== last.vids[x]; })[0], id; if (!k) return; id = last.vids[k]; loading = true;
  fetch('/v/' + id).then(function (r) { if (!r.ok) throw r.status; return r.blob(); }).then(function (b) { var u = URL.createObjectURL(b); if (clipK === k) wait[k] = u; else vv[k].src = u; vids[k] = id; loading = false; report(); loadV(); }, function () { loading = false; setTimeout(loadV, 3000); });
}
// Натискання кнопки дозволяє браузеру вмикати звук обох відео пізніше, коли скаже ведучий
function bless() {
  ['intro', 'ad'].forEach(function (k) {
    var e = vv[k], p; if (clipK === k) { e.muted = false; return; } if (!e.getAttribute('src')) return; e.muted = true; p = e.play();
    if (p && p.then) p.then(function () { if (clipK !== k) { e.pause(); e.currentTime = 0; } e.muted = false; }, function () { e.muted = false; });
  });
}
function show1(c) {
  var e = vv[c.k], id = c.id, p; clipId = id; clipK = c.k; vbad = ''; clearTimeout(clipT); if (!e.getAttribute('src')) e.src = '/v/' + last.vids[c.k];
  try { e.currentTime = 0; } catch (x) {} e.muted = !AC; vv.intro.className = c.k === 'intro' ? 'on' : ''; vv.ad.className = c.k === 'ad' ? 'on' : ''; vv[c.k === 'ad' ? 'intro' : 'ad'].pause(); vd.className = 'on'; stopJobs();
  p = e.play(); if (p && p.catch) p.catch(function (x) { if (clipId !== id || x.name === 'AbortError') return; e.muted = true; p = e.play(); if (p && p.catch) p.catch(function () { fail(id); }); });
  clipT = setTimeout(function () { if (clipId === id && e.currentTime < .05) fail(id); }, 7000);   // відео так і не пішло: не тримаємо чорний екран
}
function fail(id) { if (clipId !== id) return; vbad = 'Екран не може показати це відео'; end(id); }
function end(id) { // кажемо серверу, що відео скінчилось; якщо він мовчить, ідемо далі самі
  if (!id || clipId !== id) return; report({ end: id }); clearTimeout(clipT); clipT = setTimeout(function () { if (clipId === id) { over = id; news(last); } }, 2000);
}
function curtain() {
  var k = clipK; clearTimeout(clipT); seq = k === 'intro' ? performance.now() / 1000 : 0; clipId = ''; clipK = ''; vd.className = ''; if (seq) for (var x in beams) delete beams[x];   // капітанів світимо по одному, з темряви
  setTimeout(function () { if (clipK === k) return; vv[k].pause(); vv[k].className = ''; if (wait[k]) { vv[k].src = wait[k]; delete wait[k]; } }, 380);
}
['intro', 'ad'].forEach(function (k) { vv[k].addEventListener('ended', function () { if (clipK === k) end(clipId); }); vv[k].addEventListener('error', function () { if (clipK === k) fail(clipId); }); });
// Поки йде відео, нове під ним не показуємо: ім'я на сцені, звук і світло вмикаються вже після нього
function news(o) {
  var b = V, was; last = o; if (o.t) document.title = o.t; loadV();
  if (o.clip && o.clip.id !== over) { if (clipId !== o.clip.id) show1(o.clip); return; }
  was = clipId && clipK; if (clipId) curtain(); V = o; if (was === 'intro' && (o.sc !== 'teams' || !o.coaches.length)) seq = 0; draw();
  if (seq && was === 'intro') o.coaches.forEach(function (c, i) { fx('lamp', i, CAP(i)); }); else if (b && b.coaches) react(b, o);
}

/* --- сцени --- */
function flash(c, a) { if (STILL) return; fl.style.transition = 'none'; fl.style.background = c; fl.style.opacity = a; void fl.offsetWidth; fl.style.transition = 'opacity .9s'; fl.style.opacity = 0; }
function hero(p, w, h) { var ph = !!p.ph; return '<div class="hero' + (ph ? ' pic' : '') + '">' + (ph ? '<div class="por" style="height:' + Math.round(h * .8) + 'px">' + face(p, '') + '</div>' : '') + '<h1>' + big(p.name, w, h * (ph ? .44 : .74), H * .36) + '</h1>' + (p.note ? '<p>' + esc(p.note) + '</p>' : '') + '</div>'; }
function tag(p, n) { return p.coach ? '<p class="tag" style="' + gc(p.gel) + (n > 2 ? ';font-size:3.6vh' : '') + '"><i></i>' + (n > 2 ? '' : 'Команда: ') + esc(p.coach) + '</p>' : ''; }
function join(o, t) { return '<div class="join"><div><b>' + t + '</b><span>' + esc(bare(o.url)) + '</span></div>' + QR(o.url) + '</div>'; }
function dual(cls, st, inn) { return '<div class="' + cls + ' du" style="' + st + '"><div class="ly da">' + inn + '</div><div class="ly li" aria-hidden="true">' + inn + '</div></div>'; }
function cols(n) { return 'grid-template-columns:repeat(' + n + ',minmax(0,1fr))'; }

function html(o) {
  var a = o.aud, v = o.vote, n, p, h, z, mx, rows, c;
  if (a) {
    p = M[a.pid]; n = o.coaches.length; c = a.got && K[a.got];
    h = '<section class="aud' + (a.on.length ? ' lit' : '') + (a.st === 'done' ? ' done' : '') + '" data-k="a' + a.id + '">' + hero(p, W * .9, H * .53) + (a.st === 'done' && !c ? '<p class="thx">Дякуємо за виступ!</p>' : '') +
      '<div class="plates" style="' + cols(n) + '">' + o.coaches.map(function (x) { var i = a.on.indexOf(x.id) >= 0; return '<div data-k="' + x.id + '" class="plate' + (i ? ' on' : '') + '" style="' + gc(x.gel) + '">' + big(x.name, W * .92 / n - W * .035, H * .125, H * .125) + '<em>Беру!</em></div>'; }).join('') + '</div>';
    if (c) h += '<div class="full" data-k="full" style="' + gc(c.gel) + ';--ox:' + (lampX(c.i) * 100) + '%">' + face(p, 'fp') + '<h1>' + big(p.name, W * .9, H * (p.ph ? .34 : .48), H * .4) + '</h1><p>Команда: ' + esc(c.name) + '</p></div>';
    return h + '</section>';
  }
  if (v && v.st !== 'shown') {
    n = v.ids.length; h = '<section class="vote is-' + v.st + '" data-k="v' + v.id + '">';
    if (n === 1) { p = M[v.ids[0]]; h += '<div class="solo">' + hero(p, W * .9, H * .52) + tag(p) + '</div>'; }
    else h += '<div class="duel" style="' + cols(n) + '">' + v.ids.map(function (i) { p = M[i]; return '<div>' + face(p, 'dp') + '<h1>' + big(p.name, W * .92 / n - W * .04, H * (p.ph ? .24 : .36), H * .26) + '</h1>' + tag(p, n) + '</div>'; }).join('') + '</div>';
    return h + join(o, v.st === 'ready' ? 'Голосування після виступу' : v.st === 'open' ? 'Голосуйте на телефоні' : 'Голосування закрите') + '</section>';
  }
  if (v) {
    n = v.ids.length; h = v.ids.map(function (i) {
      p = M[i]; z = n === 1 ? fit(v.mode === 'ten' ? '10,00' : '000', W * .86, H * .5, H * (v.mode === 'ten' ? .48 : .54), 1).z : fit('000', W / n * .8, H * .34, H * .36, 1).z;
      return dual('col', gc(p.gel) + ';--v:0%', '<div><b class="x nu" style="font-size:' + z + 'px">0</b>' + (n === 1 ? '<p class="un' + (v.mode === 'ten' ? ' av' : '') + '">' + (v.mode === 'ten' ? 'середня з ' + v.total + ' ' + many(v.total, 'оцінки', 'оцінок', 'оцінок') : many(v.total, 'голос', 'голоси', 'голосів')) + '</p>' : '') + '<div class="nb" style="height:' + Math.round(H * (n === 1 ? .15 : .2)) + 'px">' + big(p.name, W / n * .88, H * (n === 1 ? .14 : .19), H * .14) + '</div><p class="ct">' + (p.coach ? (n > 2 ? '' : 'Команда: ') + esc(p.coach) : '&nbsp;') + '</p></div>');
    }).join('');
    return '<section class="resu" data-own="1" data-k="r' + v.id + W + 'x' + H + '" style="' + cols(n) + '">' + h + '</section>';
  }
  if (o.sc === 'table') {
    rows = o.table; n = rows.length; var two = n > 9, per = two ? Math.ceil(n / 2) : n, rh = Math.min(H * .115, H * .71 / Math.max(per, 1)); z = Math.min.apply(null, rows.map(function (r) { return fit(M[r.id].name, (two ? W * .45 : W * .92) * .68, rh * .62, rh * .7, 1).z; }).concat(200)); mx = rows.length ? rows[0].v : 1;
    return '<section class="tab" data-own="1" data-k="t' + o.rd + rows.map(function (r) { return r.id + r.v; }).join('') + W + 'x' + H + '"><h2>Раунд ' + o.rd + '</h2><div class="rows" style="grid-auto-flow:column;grid-template-rows:repeat(' + per + ',' + rh.toFixed(1) + 'px);column-gap:3vw">' + rows.map(function (r) { p = M[r.id]; return dual('row', gc(p.gel) + ';--v:0%;font-size:' + z + 'px" data-v="' + (mx ? r.v / mx * 100 : 0) + '" data-n="' + r.v, '<span class="x">' + esc(p.name) + '</span><b class="x nu">0</b>'); }).join('') + '</div></section>';
  }
  if (o.sc === 'teams' && o.coaches.length) {
    n = o.coaches.length; var T = o.coaches.map(function (x) { return o.ppl.filter(function (p) { return p.team === x.id; }); }), cw = W * .92 / n - W * .03; mx = Math.max.apply(null, T.map(function (t) { return t.length; }).concat(1)); rh = Math.min(H * .125, H * .58 / mx);
    z = o.ppl.filter(function (p) { return p.team; }).map(function (p) { return fit(p.name, cw, rh * .84, rh * .7).z; }).sort(function (a, b) { return a - b; }); z = z.length ? z[Math.floor(z.length / 2)] : rh * .6;
    return '<section class="teams' + (seq ? ' seq' : '') + '" data-k="tm' + o.rd + '-' + o.cut.join('') + '">' + (o.cut.length ? '<h2>Далі йдуть</h2>' : '') + '<div class="tcs" style="' + cols(n) + '">' + o.coaches.map(function (x, i) { return '<div data-k="' + x.id + '" style="' + gc(x.gel) + ';--i:' + i + '"><h3>' + big(x.name, cw, H * .105, H * .105) + '</h3><ul>' + T[i].map(function (p, j) { return '<li data-k="' + p.id + '" class="' + (p.out ? o.cut.indexOf(p.id) >= 0 ? 'out cut' : 'out' : '') + '" style="height:' + rh.toFixed(1) + 'px;--d:' + (.9 + j * .35 + i * .12) + 's">' + big(p.name, cw, rh * .84, z) + '</li>'; }).join('') + '</ul></div>'; }).join('') + '</div></section>';
  }
  if (o.sc === 'winner' && M[o.win]) { p = M[o.win]; return '<section class="win" data-k="w' + p.id + '"><p class="ov">Перемога!</p>' + hero(p, W * .92, H * .6) + tag(p) + '</section>'; }
  return '<section class="lobby" data-k="lobby"><h1>' + big(o.t, W * .5, H * .5, H * .34) + '</h1><div class="gate">' + QR(o.url) + '<p>' + esc(bare(o.url)) + '</p></div><p class="cnt">' + (o.hall ? 'У залі ' + o.hall : 'Наведіть камеру телефона на код') + '</p></section>';
}

/* --- що рухається після зміни сцени --- */
var jobs = [], done = {};
function later(t, f) { jobs.push(setTimeout(f, t * 1000)); }
function setNum(el, t) { [].forEach.call(el.querySelectorAll('.nu'), function (e) { if (e.textContent !== t) e.textContent = t; }); }
function run(dur, step, end) { var t0 = performance.now(), id = { x: 1 }; jobs.push(id); (function f() { if (!id.x) return; var q = Math.min(1, (performance.now() - t0) / 1000 / dur); step(q); if (q < 1) requestAnimationFrame(f); else if (end) end(); })(); }
function stopJobs() { jobs.forEach(function (j) { if (j.x) j.x = 0; else clearTimeout(j); }); jobs = []; }
// Результат: світло піднімається разом із числом. У парі всі ростуть однаково швидко, перший доходить догори
function grow(o) {
  var v = o.vote, el = sc.querySelector('.resu'), cs = [].slice.call(el.children), val = v.ids.map(function (i) { return score(v.mode, v.res[i]); }), mx = Math.max.apply(null, val), solo = v.ids.length === 1, key = 'r' + v.id, top = val.filter(function (x) { return x === mx; }).length;
  function put1(q) { cs.forEach(function (c, i) { var s = solo ? q : mx ? Math.min(q, val[i] / mx) : 0; c.style.setProperty('--v', (solo ? s * 100 : s * 100).toFixed(2) + '%'); setNum(c, num(v.mode, solo ? val[i] * q : Math.min(val[i], mx * q))); }); }
  function fin(quick) { if (!solo && top > 1) el.classList.add('tie'); if (!quick) { fx('hit'); flash('#fff', .5); } }
  if (done[key] || STILL) { put1(1); fin(done[key]); done[key] = 1; return; }
  done[key] = 1; put1(0); var d = solo ? 1.7 : 3.6; fx('roll', 1.5); later(1.5, function () { fx('rise', d); run(d, function (q) { put1(solo ? 1 - Math.pow(1 - q, 2) : q); }, fin); });
}
function table(o) {
  var el = sc.querySelector('.tab'), key = el.getAttribute('data-k').split(W + 'x')[0], rs = [].slice.call(el.querySelectorAll('.row')), n = rs.length, old = done[key] || STILL; done[key] = 1;
  rs.forEach(function (r, i) { var v = +r.getAttribute('data-v'), x = +r.getAttribute('data-n'); function s(q) { r.style.setProperty('--v', (v * q).toFixed(2) + '%'); setNum(r, num(o.mode, x * q)); } if (old) return s(1); s(0); r.classList.add('wait'); later((n - 1 - i) * .32 + .3, function () { r.classList.remove('wait'); fx('vote'); run(.9, function (q) { s(1 - Math.pow(1 - q, 3)); }); }); });
}
function winner(o) {
  var s = sc.querySelector('.win'), n = lamps.length, t = .5 * n + .9, key = 'w' + o.win, p = M[o.win]; if (!s) return;
  if (done[key] || STILL) { s.classList.add('go'); if (!done[key]) fx('win'); done[key] = 1; confetti(); return; }
  done[key] = 1; fx('roll', t); for (var i = 0; i < n; i++) fx('lamp', i, .1 + i * .5);
  later(t, function () { s.classList.add('go'); fx('win'); flash(gel(p.gel), .9); confetti(); });
}
function light(o) {
  var a = o.aud, v = o.vote, L = [], n = NC, c;
  if (a) { if (a.st === 'open') a.on.forEach(function (id) { c = K[id]; if (c) L.push({ k: 'c' + id, i: c.i, tx: .5, ty: .44, c: gel(c.gel), a: 1, w: .22 }); }); else if (a.got && K[a.got]) L.push({ k: 'c' + a.got, i: K[a.got].i, tx: .5, ty: .44, c: gel(K[a.got].gel), a: 1, w: .22 }); else L.push({ k: 'thx', i: Math.floor((lamps.length - 1) / 2), tx: .5, ty: .44, c: gel(-1), a: .8, w: .34 }); }
  else if (v && v.st !== 'shown') v.ids.forEach(function (id, j) { var p = M[id]; c = p.team && K[p.team]; L.push({ k: v.ids.length > 1 ? 'p' + id : 'c' + (p.team || 'x'), i: c ? c.i : Math.min(lamps.length - 1, Math.floor((j + .5) / v.ids.length * lamps.length)), tx: .04 + .92 * (j + .5) / v.ids.length, ty: .46, c: gel(p.gel), a: v.st === 'closed' ? .12 : v.st === 'open' ? 1 : .8, w: v.ids.length > 1 ? .2 : .3 }); });
  else if (v || o.sc === 'table') L = [];
  else if (o.sc === 'teams' && n) o.coaches.forEach(function (x, i) { L.push({ k: 'c' + x.id, i: i, tx: lampX(i), ty: .6, c: gel(x.gel), a: .62, w: .5 / n, d: seq ? Math.max(0, seq + CAP(i) - performance.now() / 1000) : 0 }); });
  else if (o.sc === 'winner') lamps.forEach(function (x, i) { var q = n ? o.coaches[i] : null; L.push({ k: 'c' + (q ? q.id : 'l' + i), i: i, tx: .5, ty: .5, c: gel(q ? q.gel : -1), a: 1, w: .26, d: done['w' + o.win] === 2 ? 0 : .1 + i * .5 }); });
  else lamps.forEach(function (x, i) { var q = n ? o.coaches[i] : null; L.push({ k: 'c' + (q ? q.id : 'l' + i), i: i, tx: .2 + .24 * (i + .5) / lamps.length, ty: .5, c: gel(q ? q.gel : -1), a: .5, w: .17, sway: STILL ? 0 : .14 }); });
  aim(L);
  var lob = !a && !v && (o.sc === 'lobby' || (o.sc === 'teams' && !n)), vis = v && v.st !== 'shown';
  crowd.a = lob || vis ? 1 : 0; crowd.on = vis ? v.total : 0; crowd.base = vis ? .26 : .6; crowd.x1 = vis ? 1 - (.03 + .2 * H / W + .5 * H / W) : .97; crowd.x0 = .03; if (crowd.a) seats(Math.max(o.hall, crowd.on));
}
function react(b, o) {
  var a = o.aud, v = o.vote, x = b.aud, y = b.vote;
  if (a && (!x || x.id !== a.id)) fx('stage');
  if (a && x && x.id === a.id) {
    a.on.forEach(function (id, i) { if (x.on.indexOf(id) < 0 && K[id]) { fx('lamp', i); flash(gel(K[id].gel), .75); } });
    if (a.st === 'done' && x.st !== 'done') fx(a.got ? 'take' : 'off');
  }
  if (v && (!y || y.id !== v.id)) fx('stage');
  if (v && y && y.id === v.id) { if (v.st === 'open' && y.st === 'ready') { fx('open'); flash('#fff1d6', .3); } if (v.st === 'open' && v.total > y.total) fx('vote'); if (v.st === 'closed' && y.st === 'open') fx('off'); }
  if (o.cut.length && o.sc === 'teams' && b.cut.join() !== o.cut.join()) later(1, function () { fx('gone'); });
}
var lastK = '';
function draw() {
  var o = V, el, k; if (!o || !o.coaches) return; if (o.sc !== 'teams' || o.aud || o.vote) seq = 0; NC = o.coaches.length; M = {}; K = {}; o.ppl.forEach(function (p) { M[p.id] = p; }); o.coaches.forEach(function (c, i) { c.i = i; K[c.id] = c; });
  rig(NC || 3); morph(sc, html(o)); el = sc.firstElementChild; k = el ? el.getAttribute('data-k') : '';
  if (k !== lastK) { lastK = k; stopJobs(); if (o.sc !== 'winner') bits = []; if (o.vote && o.vote.st === 'shown') grow(o); else if (o.sc === 'table' && !o.vote && !o.aud) table(o); else if (o.sc === 'winner') winner(o); }
  light(o);
}
goB.onclick = function () { sound(); bless(); report(); awake(true); goB.className = 'off'; var d = document.documentElement, f = d.requestFullscreen || d.webkitRequestFullscreen; if (f) try { var r = f.call(d); if (r && r.catch) r.catch(function () {}); } catch (e) {} };
var curT = null; document.addEventListener('mousemove', function () { document.body.style.cursor = ''; clearTimeout(curT); curT = setTimeout(function () { document.body.style.cursor = 'none'; }, 3000); });
mist(); size(); rig(3); requestAnimationFrame(frame);
link('role=screen&sid=' + SID, news); setInterval(report, 12000);
window.addEventListener('resize', size); redraw(draw); awake(true);
setInterval(function () { fetch('/api/ping').catch(function () {}); }, 240000);
`,
  host: String.raw`
/* ---------- ведучий ---------- */
var KEY = new URLSearchParams(location.search).get('key') || '', dockK = '', hold = 0, sure = '', sureT = null;
var ui = { tab: '', edit: '', qr: '', more: '', multi: false, sel: [], by: '', n: 0, over: {}, rd: 0 };

function act(a, o) { o = o || {}; o.a = a; hold = Date.now() + 450; return post('/api/host', o, KEY).then(function (r) { if (!r.ok && r.err) say(r.err); return r; }, function () { say('Немає зв’язку. Спробуйте ще раз'); return { ok: false }; }); }
function P(id) { return V.ppl.filter(function (p) { return p.id === id; })[0]; }
function C(id) { return V.coaches.filter(function (c) { return c.id === id; })[0]; }
function live(p) { return !p.out && !!(p.team || V.res[p.id] || !V.coaches.length); }
function votes(n) { return n + ' ' + many(n, 'голос', 'голоси', 'голосів'); }
function resT(p) { var r = V.res[p.id]; return !r ? '' : V.mode === 'ten' ? (r.n ? num('ten', score('ten', r)) + ' (' + r.n + ' ' + many(r.n, 'оцінка', 'оцінки', 'оцінок') + ')' : 'без оцінок') : votes(r.n); }
function B(a, t, o) { o = o || {}; return '<button class="btn ' + (o.c || '') + '" data-a="' + a + '"' + (o.id !== undefined ? ' data-id="' + esc(o.id) + '"' : '') + (o.v !== undefined ? ' data-v="' + esc(o.v) + '"' : '') + (o.s ? ' style="' + o.s + '"' : '') + (o.p !== undefined ? ' aria-pressed="' + !!o.p + '"' : '') + (o.k ? ' data-k="' + o.k + '"' : '') + '>' + t + '</button>'; }
// Небезпечні дії просять друге натискання
function ask(key, a, t, o) { return sure === key ? B(a, 'Точно?', Object.assign({}, o, { c: (o && o.c || '') + ' warn' })) : B('ask', t, Object.assign({}, o, { v: key })); }
function seg(a, cur, list, label) { return '<div class="seg" role="group" aria-label="' + label + '">' + list.map(function (x) { return '<button data-a="' + a + '" data-v="' + x[0] + '" aria-pressed="' + (cur === x[0]) + '">' + x[1] + '</button>'; }).join('') + '</div>'; }
function linkBox(u, t) { return '<div class="lk">' + QR(u) + '<div><p>' + t + '</p><p class="url">' + esc(bare(u)) + '</p>' + B('copy', navigator.share && matchMedia('(pointer:coarse)').matches ? 'Надіслати' : 'Копіювати', { v: u }) + '</div></div>'; }

/* --- вкладка «Склад» --- */
function person(p) {
  var o = ui.edit === p.id, d = ' data-id="' + p.id + '"';
  return '<li data-k="' + p.id + '"' + (o ? ' class="open"' : '') + '><button class="pr" data-a="edit"' + d + ' aria-expanded="' + o + '">' + face({ ph: p.photo }, 'th') + '<div><b>' + esc(p.name) + '</b>' + (p.note ? '<small>' + esc(p.note) + '</small>' : '') + '</div><span>' + (o ? 'Готово' : 'Змінити') + '</span></button>' + (o ?
    '<div class="ed"><label>Ім’я<input data-f="name"' + d + ' value="' + esc(p.name) + '" maxlength="60"></label><label>Пісня або підпис під ім’ям<input data-f="note"' + d + ' value="' + esc(p.note) + '" maxlength="80"></label>' +
    '<label>Команда<select data-f="team"' + d + '><option value="">Без команди</option>' + V.coaches.map(function (c) { return '<option value="' + c.id + '"' + (p.team === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>'; }).join('') + '</select></label>' +
    '<div class="bt"><label class="btn">' + (p.photo ? 'Замінити фото' : 'Додати фото') + '<input type="file" accept="image/*" data-f="photo"' + d + '></label>' + (p.photo ? B('nophoto', 'Прибрати фото', { id: p.id }) : '') + ask('del' + p.id, 'del', 'Видалити', { id: p.id }) + '</div></div>' : '') + '</li>';
}
function addForm(team, ph) { return '<form class="add" data-form="add" data-team="' + team + '"><input name="n" placeholder="' + ph + '" maxlength="2000" autocomplete="off" aria-label="' + ph + '"><button class="btn">Додати</button></form>'; }
function cast(o) {
  var free = o.ppl.filter(function (p) { return !p.team; }), empty = !o.ppl.length, pv = prev();
  return '<section class="cast" data-k="cast">' + (empty ? '<div class="box" data-k="hello"><p>' + (o.coaches.length ? 'Капітани вже вписані. Тепер додайте учасників: кого вже поділили, того в команду, решту в «Без команди». Їх капітани оберуть своєю кнопкою.' : 'Спершу капітани, потім люди в їхні команди. Хто ще без команди, того капітани оберуть своєю кнопкою.') + '</p>' + (pv ? '' : '<p class="hint">Уже вписували все на іншому пристрої? Відкрийте ведучого там, і дані повернуться.</p>') + '</div>' : '') +
    '<div class="cols"><div>' + o.coaches.map(function (c) {
      var q = ui.qr === c.id;
      return '<div class="team" data-k="' + c.id + '" style="' + gc(c.gel) + '"><div class="tt"><button class="dot" data-a="color" data-id="' + c.id + '" aria-label="Інший колір світла: ' + esc(c.name) + '"></button><input data-f="coach" data-id="' + c.id + '" value="' + esc(c.name) + '" maxlength="40" aria-label="Ім’я капітана">' +
        B('qr', c.on ? 'На зв’язку' : 'Кнопка капітана', { id: c.id, c: 'sm' + (c.on ? ' ok' : ''), p: q }) + (sure === 'cd' + c.id ? B('coachDel', 'Точно?', { id: c.id, c: 'sm warn' }) : '<button class="ic" data-a="ask" data-v="cd' + c.id + '" aria-label="Видалити капітана ' + esc(c.name) + '">✕</button>') + '</div>' +
        (q ? linkBox(o.url + '/t/' + c.key, 'Особиста кнопка капітана. Нехай наведе на код камеру свого телефона') : '') +
        '<ul>' + o.ppl.filter(function (p) { return p.team === c.id; }).map(person).join('') + '</ul>' + addForm(c.id, 'Ім’я учасника') + '</div>';
    }).join('') + (o.coaches.length < 8 ? '<form class="add new" data-k="newcoach" data-form="coach"><input name="n" placeholder="Ім’я капітана" maxlength="40" autocomplete="off" aria-label="Ім’я капітана"><button class="btn go">Додати капітана</button></form>' : '') + '</div><div>' +
    '<div class="team free" data-k="free"><h3>Без команди</h3><p class="hint">Коли вони вийдуть на сцену, у капітанів засвітиться кнопка.</p><ul>' + free.map(person).join('') + '</ul>' + addForm('', 'Імена через кому') + '</div>' +
    '<div class="box" data-k="links"><h2>Посилання</h2>' + linkBox(o.url, 'Для глядачів. Цей код є й на великому екрані') + '<div class="ln"><p>Великий екран<br><span class="url">' + esc(bare(o.url)) + '/screen</span></p><a class="btn" href="/screen" target="_blank" rel="noopener">Відкрити</a></div><label class="fld">Назва на екрані<input data-f="title" value="' + esc(o.t) + '" maxlength="60"></label></div>' +
    '<div class="box" data-k="keep"><h2>Збереження</h2><p class="hint">Усе записується в цьому браузері. Якщо сервер перезапуститься, дані повернуться, щойно ви відкриєте цю сторінку тут.</p><p class="hint">Надійніше: збережіть файл data.json і покладіть його на GitHub поруч із server.js. Тоді шоу відкриється з цими людьми на будь-якому пристрої.</p><div class="bt"><a class="btn" href="/api/export?key=' + encodeURIComponent(KEY) + '" download="data.json">Зберегти файл</a><label class="btn">Відкрити файл<input type="file" accept=".json,application/json" data-f="file"></label></div>' +
    (pv ? '<div class="ln"><p>Є копія іншого шоу: ' + pv + '</p>' + B('prev', 'Відкрити') + '</div>' : '') + '</div>' +
    '<div class="box" data-k="reset"><h2>Почати спочатку</h2><p class="hint">Голоси й раунди зітруться, люди залишаться.</p><div class="bt">' + ask('ag', 'again', 'Команди лишити') + ask('ag2', 'again', 'Команди розпустити', { id: 'teams' }) + ask('wipe', 'wipe', 'Стерти все') + '</div></div></div></div></section>';
}

/* --- вкладка «Ефір» --- */
function rowP(p) {
  var on = ui.sel.indexOf(p.id) >= 0, now = (V.vote && V.vote.ids.indexOf(p.id) >= 0) || (V.aud && V.aud.pid === p.id), r = resT(p), m = ui.more === p.id;
  return '<li data-k="' + p.id + '" class="' + (now ? 'now' : '') + '">' + (ui.multi ? '<button class="chk" data-a="sel" data-id="' + p.id + '" aria-pressed="' + on + '"><i></i><b>' + esc(p.name) + '</b><small>' + r + '</small></button>' :
    '<div class="pp"><div><b>' + esc(p.name) + '</b><small>' + (now ? 'на сцені' : r) + '</small></div>' + B('stage', r ? 'Ще раз' : 'На сцену', { id: p.id, c: r ? '' : 'go' }) + '<button class="ic" data-a="more" data-id="' + p.id + '" aria-expanded="' + m + '" aria-label="Інші дії: ' + esc(p.name) + '">⋯</button></div>' +
    (m ? '<div class="bt">' + (!p.team && V.coaches.length ? B('direct', 'Одразу голосування залу', { id: p.id }) : '') + B('out', 'Вибуває', { id: p.id, v: 1 }) + ask('win' + p.id, 'win', 'Оголосити перемогу', { id: p.id }) + '</div>' : '')) + '</li>';
}
function plan() { // хто йде далі: найкращі в кожній команді або загалом
  var all = V.ppl.filter(live).map(function (p) { var r = V.res[p.id]; return { p: p, v: r ? score(V.mode, r) : -1, n: r ? r.n : 0 }; }).sort(function (a, b) { return b.v - a.v || b.n - a.n; }), g = {}, mx = 0, out = { all: all, pass: {}, tie: [] }, groups;
  all.forEach(function (x) { var k = x.p.team || '-'; (g[k] = g[k] || []).push(x); mx = Math.max(mx, g[k].length); });
  if (ui.rd !== V.rd) { ui.rd = V.rd; ui.over = {}; ui.by = ''; ui.n = 0; }
  if (!ui.by) { ui.by = mx > 1 && Object.keys(g).length > 1 ? 'team' : 'all'; }
  out.max = Math.max(1, ui.by === 'team' ? mx : all.length); if (!ui.n) ui.n = Math.max(1, Math.floor(out.max / 2)); ui.n = Math.min(ui.n, out.max);
  groups = ui.by === 'team' ? Object.keys(g).map(function (k) { return g[k]; }) : [all];
  groups.forEach(function (l) { l.forEach(function (x, i) { out.pass[x.p.id] = i < ui.n; }); var a = l[ui.n - 1], b = l[ui.n]; if (a && b && a.v >= 0 && a.v === b.v && a.n === b.n && !out.tie.length) out.tie = l.filter(function (x) { return x.v === a.v && x.n === a.n; }).map(function (x) { return x.p.id; }); });
  Object.keys(ui.over).forEach(function (id) { if (id in out.pass) out.pass[id] = ui.over[id]; }); return out;
}
function cutBox(o) {
  var q = plan(), pass = q.all.filter(function (x) { return q.pass[x.p.id]; }).length, no = q.all.filter(function (x) { return x.v < 0; }), n = q.all.length;
  return '<div class="box cut" data-k="cut"><h2>Хто йде далі</h2><div class="ctl">' + seg('by', ui.by, [['team', 'З кожної команди'], ['all', 'З усіх разом']], 'Як відбирати') + '<div class="step"><button data-a="n" data-v="-1" aria-label="Менше">−</button><b>' + ui.n + '</b><button data-a="n" data-v="1" aria-label="Більше">+</button></div></div>' +
    (no.length ? '<p class="hint">Ще не голосували: ' + no.map(function (x) { return esc(x.p.name); }).join(', ') + '</p>' : '') +
    (q.tie.length ? '<div class="ln"><p>Порівну на межі: ' + q.tie.map(function (i) { return esc(P(i).name); }).join(', ') + '</p>' + B('duel', 'Хто кращий?', { v: q.tie.join() }) + '</div>' : '') +
    '<ol>' + q.all.map(function (x) { var y = q.pass[x.p.id], c = C(x.p.team); return '<li data-k="' + x.p.id + '" style="' + gc(c ? c.gel : -1) + '"><button data-a="pass" data-id="' + x.p.id + '" aria-pressed="' + y + '"><i></i><b>' + esc(x.p.name) + '</b><small>' + (x.v < 0 ? 'без голосів' : resT(x.p)) + '</small><span>' + (y ? 'Далі' : 'Вибуває') + '</span></button></li>'; }).join('') + '</ol>' +
    ask('round', 'round', pass === n ? 'Завершити раунд, ідуть усі' : 'Завершити раунд: далі ' + pass + ', вибуває ' + (n - pass), { c: 'go wide' }) + '</div>';
}
// Чи готовий великий екран: чи відкритий, чи зі звуком, чи завантажив відео
function status(o) {
  var on = o.scr.filter(function (x) { return x.on; }), n = (o.vids.intro ? 1 : 0) + (o.vids.ad ? 1 : 0), g = on.length ? Math.max.apply(null, on.map(function (x) { return x.got; })) : 0, bad = on.filter(function (x) { return x.bad; })[0];
  function w(t) { return '<p class="wrn" data-k="st" role="status">' + t + '</p>'; }
  if (!o.scr.length) return w('Великий екран не відкрито. Відкрийте на комп’ютері з колонками: <b>' + esc(bare(o.url)) + '/screen</b>');
  if (!on.length) return w('На великому екрані не ввімкнено звук. Натисніть там «Увімкнути звук і весь екран»');
  if (bad) return w(esc(bad.bad));
  return '<p class="hint" data-k="st" role="status">' + (g < n ? 'Екран завантажує відео: ' + g + ' з ' + n : 'Екран готовий: звук увімкнено' + (n ? ', відео завантажено' : '')) + '</p>';
}
function air(o) {
  var act1 = o.ppl.filter(live), free = o.ppl.filter(function (p) { return !p.out && !live(p); }), out = o.ppl.filter(function (p) { return p.out; }), locked = o.rank.length || (o.vote && o.vote.st !== 'ready'), h;
  if (!o.ppl.length) return '<section class="air" data-k="air">' + status(o) + '<p class="hint">Поки нікого випускати на сцену. Спершу впишіть людей у «Складі».</p></section>';
  h = '<div class="list">' + status(o) + '<div class="rh"><h2>Раунд ' + o.rd + '</h2>' + (locked ? '<p class="hint">Зал ' + (o.mode === 'ten' ? 'ставить оцінку 1–10' : 'голосує однією кнопкою') + '</p>' : seg('mode', o.mode, [['one', 'Одна кнопка'], ['ten', 'Оцінка 1–10']], 'Як голосує зал')) + '</div>' + (o.vids.ad ? '<button class="chk adt" data-k="adt" data-a="ad" data-v="' + (o.ad ? '' : 1) + '" aria-pressed="' + o.ad + '"><i></i><b>Реклама перед кожним виходом на сцену</b></button>' : '');
  if (!o.win && (o.rd > 1 || act1.length < 5)) {
    if (act1.length === 1 && !free.length && (o.rd > 1 || out.length)) h += '<div class="box final" data-k="fin"><p>Лишається одна людина</p>' + B('win', 'Оголосити перемогу: ' + esc(act1[0].name), { id: act1[0].id, c: 'go' }) + '</div>';
    else if (act1.length > 1 && act1.length < 5 && !free.length) h += '<div class="box final" data-k="fin"><p>У грі ' + act1.length + '. Можна одразу обрати найкращого: зал побачить усіх і натисне одне ім’я</p>' + B('duel', 'Фінал: хто кращий?', { v: act1.map(function (p) { return p.id; }).join(), c: 'go' }) + '</div>';
  }
  h += o.coaches.map(function (c) { var l = act1.filter(function (p) { return p.team === c.id; }); return l.length ? '<div class="grp" data-k="' + c.id + '" style="' + gc(c.gel) + '"><h3><i></i>' + esc(c.name) + '</h3><ul>' + l.map(rowP).join('') + '</ul></div>' : ''; }).join('');
  var solo = act1.filter(function (p) { return !p.team; }); if (solo.length) h += '<div class="grp" data-k="solo">' + (o.coaches.length ? '<h3>Без команди, але вже з голосами</h3>' : '') + '<ul>' + solo.map(rowP).join('') + '</ul></div>';
  if (free.length) h += '<div class="grp" data-k="free"><h3>Чекають на капітана</h3><ul>' + free.map(rowP).join('') + '</ul></div>';
  if (act1.length > 1) h += '<div class="bt" data-k="mb">' + B('multi', ui.multi ? 'Скасувати вибір' : 'Поставити кількох одне проти одного') + '</div>';
  if (o.rank.length) h += cutBox(o);
  if (out.length) h += '<div class="grp gone" data-k="gone"><h3>Поза грою</h3><ul>' + out.map(function (p) { return '<li data-k="' + p.id + '"><div class="pp"><div><b>' + esc(p.name) + '</b><small>раунд ' + p.out + '</small></div>' + B('out', 'Повернути', { id: p.id, v: 0 }) + '</div></li>'; }).join('') + '</ul></div>';
  return '<section class="air" data-k="air">' + h + '</div></section>';
}
// Хто наступний у списку: спершу ті, хто ще не виступав у цьому раунді
function next(o) {
  var on = o.vote ? o.vote.ids : o.aud ? [o.aud.pid] : [], fr = o.ppl.filter(function (p) { return !p.out && !live(p); }), l = [];
  o.coaches.forEach(function (c) { o.ppl.forEach(function (p) { if (p.team === c.id && live(p) && !o.res[p.id]) l.push(p); }); });
  if (!o.coaches.length) l = o.ppl.filter(function (p) { return live(p) && !o.res[p.id]; });
  l = (o.aud || !o.rank.length && fr.length ? fr.concat(l) : l.concat(fr)).filter(function (p) { return on.indexOf(p.id) < 0; });
  return l.length ? '<div class="ln nx"><p>Далі: <b>' + esc(l[0].name) + '</b></p>' + B('stage', 'На сцену', { id: l[0].id }) + '</div>' : '';
}
// Панель унизу: що зараз відбувається і головна кнопка
function dock(o) {
  var a = o.aud, v = o.vote, p, h = '', names, top, chips = '<div class="chips"><span>На екрані</span>' + [['lobby', 'QR-код'], ['teams', 'Команди'], ['table', 'Рейтинг'], ['winner', 'Перемога']].filter(function (x) { return x[0] === 'table' ? o.rank.length : x[0] === 'winner' ? o.win : x[0] === 'teams' ? o.coaches.length : 1; }).map(function (x) { return '<button data-a="scene" data-v="' + x[0] + '" aria-pressed="' + (!a && !v && o.sc === x[0]) + '">' + x[1] + '</button>'; }).join('') + '</div>';
  if (o.vids.intro || o.vids.ad) chips += '<div class="chips"><span>Увімкнути відео</span>' + (o.vids.intro ? '<button data-a="intro">Вступ</button>' : '') + (o.vids.ad ? '<button data-a="video">Реклама</button>' : '') + '</div>';
  if (o.clip) return '<p class="hint">' + (o.clip.k === 'intro' ? 'На екрані вступ. Після нього з’являться капітани' : 'На екрані реклама') + '</p>' + (o.clip.who ? '<p class="big">Далі на сцені ' + esc(o.clip.who) + '</p>' : '') + B('skip', 'Пропустити відео', { c: 'wide' });
  if (ui.multi) {
    names = ui.sel.map(function (i) { return P(i) && P(i).name; }).filter(Boolean);
    return '<p class="big">' + (names.length ? names.map(esc).join(', ') : 'Позначте двох або більше') + '</p>' + (names.length > 1 ? B('versus', 'На сцену: хто кращий?', { c: 'go wide' }) : '');
  }
  if (a) {
    p = P(a.pid);
    if (a.st === 'open') h = '<p class="big">На сцені ' + esc(p.name) + '</p><p class="hint">' + (a.on.length ? 'Хто бере до себе? Торкніться команди' : 'Чекаємо, хто з капітанів натисне') + '</p>' + (a.on.length ? '<div class="takes">' + a.on.map(function (i) { var c = C(i); return c ? B('take', esc(c.name), { id: i, k: i, c: 'gel', s: gc(c.gel) }) : ''; }).join('') + '</div>' : '') +
      '<div class="bulbs"><span>Натиснути за капітана</span>' + o.coaches.map(function (c) { return '<button data-k="' + c.id + '" data-a="lamp" data-id="' + c.id + '" aria-pressed="' + (a.on.indexOf(c.id) >= 0) + '" style="' + gc(c.gel) + '"><i></i>' + esc(c.name) + '</button>'; }).join('') + '</div>' + B('take', a.on.length ? 'Завершити без команди' : 'Ніхто не натиснув, завершити', { id: '', k: 'none', c: 'wide' });
    else h = '<p class="big">' + esc(p.name) + (a.got && C(a.got) ? ' тепер у команді: ' + esc(C(a.got).name) : ' поки без команди') + '</p>' + next(o) + chips;
  } else if (v) {
    names = v.ids.map(function (i) { return esc(P(i).name); }); top = v.top.length === 1 ? v.top[0] : '';
    var one = v.mode !== 'pick', all = V.ppl.filter(live), fin = !one && all.length === v.ids.length && all.every(function (x) { return v.ids.indexOf(x.id) >= 0; });
    var res = one ? '<b>' + (v.mode === 'ten' ? num('ten', score('ten', v.res[v.ids[0]])) : votes(v.total)) + '</b>' + (v.mode === 'ten' ? ' <small>' + v.total + ' ' + many(v.total, 'оцінка', 'оцінки', 'оцінок') + '</small>' : '') : v.ids.slice().sort(function (x, y) { return v.res[y].n - v.res[x].n; }).map(function (i) { return '<b>' + v.res[i].n + '</b> ' + esc(P(i).name); }).join('<br>');
    if (v.st === 'ready') h = '<p class="big">На сцені ' + names.join(' і ') + '</p>' + B('open', 'Відкрити голосування', { c: 'go wide' }) + chips;
    else if (v.st === 'open') h = '<p class="big">Зал голосує: ' + names.join(' чи ') + '</p><p class="live"><b>' + v.total + '</b> з ' + Math.max(o.hall, v.total) + ' телефонів</p>' + B('close', 'Закрити голосування', { c: 'go wide' });
    else {
      h = '<p class="hint">' + (v.st === 'shown' ? 'Результат на екрані' : 'Голосування закрите. Результат бачите лише ви') + (one ? ': ' + names[0] : v.top.length > 1 ? '. Нічия' : '') + '</p><p class="live">' + res + '</p>';
      if (v.st === 'closed') h += B('show', 'Показати результат на екрані', { c: 'go wide' });
      else if (!one) h += top ? (fin ? B('win', 'Оголосити перемогу: ' + esc(P(top).name), { id: top, c: 'go wide' }) : '') + B('drop', 'Далі йде ' + esc(P(top).name) + ', решта вибуває', { c: 'wide' + (fin ? '' : ' go') }) : B('duel', 'Голосувати ще раз', { v: v.ids.join(), c: 'go wide' });
      h += (one ? next(o) : '') + chips;
    }
  } else if (o.vids.intro && !o.intro && o.rd === 1 && !o.rank.length) h = B('intro', 'Почати шоу: вступне відео', { c: 'go wide' }) + next(o) + chips;
  else h = (o.sc === 'winner' && P(o.win) ? '<p class="big">Перемога: ' + esc(P(o.win).name) + '</p>' : next(o) || (o.ppl.length ? '<p class="hint">Натисніть «На сцену» біля того, хто виступає</p>' : '')) + chips;
  return h;
}

/* --- копія в браузері: сервер на безкоштовному тарифі після сну все забуває --- */
var BK = 'golos-bk', PV = 'golos-prev', bkT = null, busy = false, mem = {};
function load(k) { try { return JSON.parse(get(k)); } catch (e) { return null; } }
function some(b) { return !!(b && (b.coaches.length || b.people.length)); }
function prev() { var b = mem.pv === undefined ? mem.pv = load(PV) : mem.pv; if (!some(b) || b.origin === V.origin) return ''; return b.coaches.length + ' ' + many(b.coaches.length, 'капітан', 'капітани', 'капітанів') + ', ' + b.people.length + ' ' + many(b.people.length, 'учасник', 'учасники', 'учасників') + ', ' + new Date(b.saved).toLocaleString('uk', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }); }
function restore(st, force) {
  busy = true; var ph = {}; st.people.forEach(function (p) { var d = p.photo && get('golos-ph-' + p.photo); if (d) ph[p.photo] = d; });
  return post('/api/restore', { state: st, photos: ph, force: !!force }, KEY).then(function (r) { busy = false; if (r.ok && !r.skip) say(force ? 'Копію відкрито' : 'Сервер перезапускався. Дані повернулися'); else if (r.err) say(r.err); return r; }, function () { busy = false; });
}
function backup(o) {
  if (busy) return; var b = mem.bk === undefined ? mem.bk = load(BK) : mem.bk;
  if (some(b) && b.saved > o.saved && (!o.saved || b.origin === o.origin)) return restore(b);
  if (some(b) && b.origin !== o.origin) { put(PV, JSON.stringify(b)); mem.pv = b; mem.bk = null; }
  if (o.saved && (!mem.bk || mem.bk.saved !== o.saved) && !bkT) bkT = setTimeout(function () {
    bkT = null; fetch('/api/export?light=1&key=' + encodeURIComponent(KEY)).then(function (r) { return r.json(); }).then(function (j) { if (j.state) { mem.bk = j.state; put(BK, JSON.stringify(j.state)); pics(j.state); } }).catch(function () {});
  }, 1500);
}
function pics(st) { // фото зберігаються окремо й лише раз
  var need = {}; [st, mem.pv].forEach(function (s) { if (s) s.people.forEach(function (p) { if (p.photo) need[p.photo] = 1; }); });
  try { for (var i = localStorage.length - 1; i >= 0; i--) { var k = localStorage.key(i); if (/^golos-ph-/.test(k) && !need[k.slice(9)]) localStorage.removeItem(k); } } catch (e) {}
  Object.keys(need).forEach(function (id) { if (get('golos-ph-' + id) || mem['f' + id]) return; mem['f' + id] = 1; fetch('/photo/' + id).then(function (r) { if (!r.ok) throw 0; return r.blob(); }).then(function (b) { var f = new FileReader(); f.onload = function () { put('golos-ph-' + id, f.result); }; f.readAsDataURL(b); }).catch(function () { mem['f' + id] = 0; }); });
}

/* --- малювання й дії --- */
function login(t) { app.innerHTML = '<form class="login"><h1 class="x">Ведучий</h1><p>' + t + '</p><label class="fld">Пароль ведучого<input name="k" type="password" autocomplete="current-password" required></label><button class="btn go wide">Увійти</button></form>'; app.querySelector('form').onsubmit = function (e) { e.preventDefault(); location.href = '/host?key=' + encodeURIComponent(this.k.value.trim()); }; }
function draw() {
  var o = V; if (!o.coaches) return; if (!ui.tab) ui.tab = o.ppl.length && (o.saved && (o.rank.length || o.aud || o.vote || o.rd > 1)) ? 'air' : 'cast';
  ui.sel = ui.sel.filter(function (i) { return P(i) && !P(i).out; });
  // Відео скінчилось саме, і панель змінилась під пальцем: пів секунди не приймаємо дотиків
  var dk = o.clip ? 'clip' : ''; if (dk !== dockK) { dockK = dk; hold = Math.max(hold, Date.now() + 500); }
  morph(app, '<div class="hs t-' + ui.tab + '"><header class="hd"><b class="x">' + esc(o.t) + '</b><span>' + (o.hall ? o.hall + ' ' + many(o.hall, 'телефон', 'телефони', 'телефонів') + ' у залі' : 'Глядачів ще нема') + '</span><button class="btn sm" data-a="undo"' + (o.undo ? '' : ' disabled') + '>Скасувати' + (o.undo ? '<small>' + esc(o.undo) + '</small>' : '') + '</button></header>' +
    '<nav class="tabs"><button data-a="tab" data-v="cast" aria-pressed="' + (ui.tab === 'cast') + '">Склад</button><button data-a="tab" data-v="air" aria-pressed="' + (ui.tab === 'air') + '">Ефір</button></nav>' +
    (ui.tab === 'cast' ? cast(o) : air(o) + '<div class="dock" data-k="dock" role="status">' + dock(o) + '</div>') + '</div>');
  var d = $('.dock'); if (d) $('.hs').style.setProperty('--dock', d.offsetHeight + 'px');
}
function names(s) { return s.split(/[\n,;]+/).map(function (x) { return x.trim(); }).filter(Boolean); }
function photo(file, id) {
  var u = URL.createObjectURL(file), i = new Image();
  i.onload = function () { var k = Math.min(1, 720 / Math.max(i.naturalWidth, i.naturalHeight)), c = document.createElement('canvas'), d; c.width = Math.round(i.naturalWidth * k); c.height = Math.round(i.naturalHeight * k); c.getContext('2d').drawImage(i, 0, 0, c.width, c.height); URL.revokeObjectURL(u); d = c.toDataURL('image/jpeg', .82);
    post('/api/photo', { id: id, data: d }, KEY).then(function (r) { if (r.ok) put('golos-ph-' + r.id, d); else say(r.err); }, function () { say('Фото не дійшло. Спробуйте ще раз'); }); };
  i.onerror = function () { say('Браузер не відкриває це фото. Збережіть його як JPG'); }; i.src = u;
}
function copy(u) {
  if (navigator.share && matchMedia('(pointer:coarse)').matches) return navigator.share({ url: u }).catch(function () {});
  function old() { var t = document.createElement('textarea'); t.value = u; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); say('Посилання скопійовано'); }
  if (navigator.clipboard) navigator.clipboard.writeText(u).then(function () { say('Посилання скопійовано'); }, old); else old();
}
app.addEventListener('click', function (e) {
  var b = e.target.closest('[data-a]'); if (!b || b.disabled) return; var a = b.getAttribute('data-a'), id = b.getAttribute('data-id'), v = b.getAttribute('data-v'), wasSure = sure; awake(true);
  if (Date.now() < hold && b.closest('.dock')) return;             // випадкове друге натискання не чіпає наступну кнопку
  if (a !== 'ask') sure = '';
  if (a === 'ask') { sure = v; hold = Date.now() + 350; clearTimeout(sureT); sureT = setTimeout(function () { sure = ''; draw(); }, 4000); }
  else if (wasSure && b.classList.contains('warn') && Date.now() < hold) { sure = wasSure; return; }
  else if (a === 'tab') { ui.tab = v; window.scrollTo(0, 0); }
  else if (a === 'edit') ui.edit = ui.edit === id ? '' : id;
  else if (a === 'qr') ui.qr = ui.qr === id ? '' : id;
  else if (a === 'more') ui.more = ui.more === id ? '' : id;
  else if (a === 'copy') copy(v);
  else if (a === 'prev') restore(mem.pv, true);
  else if (a === 'color') { var g = C(id).gel; act('coachSet', { id: id, gel: (g + 1) % GELS.length }); }
  else if (a === 'nophoto') act('set', { id: id, photo: '' });
  else if (a === 'coachDel' || a === 'del') { act(a, { id: id }); ui.edit = ''; }
  else if (a === 'multi') { ui.multi = !ui.multi; ui.sel = []; ui.more = ''; }
  else if (a === 'sel') { if (ui.sel.indexOf(id) < 0) ui.sel.push(id); else ui.sel = ui.sel.filter(function (x) { return x !== id; }); }
  else if (a === 'versus') { act('stage', { ids: ui.sel }); ui.multi = false; ui.sel = []; }
  else if (a === 'duel') act('stage', { ids: v.split(',') });
  else if (a === 'stage' || a === 'direct') { act('stage', { ids: [id], vote: a === 'direct' }); ui.more = ''; }
  else if (a === 'by') { ui.by = v; ui.n = 0; ui.over = {}; }
  else if (a === 'n') { ui.n = Math.max(1, ui.n + +v); ui.over = {}; }
  else if (a === 'pass') ui.over[id] = b.getAttribute('aria-pressed') !== 'true';
  else if (a === 'round') { var q = plan(); act('round', { pass: Object.keys(q.pass).filter(function (k) { return q.pass[k]; }) }); }
  else if (a === 'again') act('again', { teams: id === 'teams' });
  else if (a === 'out') { act('out', { id: id, v: v === '1' }); ui.more = ''; }
  else { act(a, { id: id, v: v }); if (a === 'win') ui.more = ''; }
  draw();
});
app.addEventListener('submit', function (e) {
  var f = e.target, k = f.getAttribute('data-form'), i = f.elements.n, t = i && i.value; if (!k) return; e.preventDefault(); i.focus(); if (!t.trim()) return;
  i.value = '';   // поле вільне одразу: можна писати наступне ім'я, не чекаючи відповіді
  (k === 'coach' ? act('coachAdd', { name: t }) : act('add', { names: names(t), team: f.getAttribute('data-team') })).then(function (r) { if (!r.ok && !i.value) i.value = t; });
});
app.addEventListener('paste', function (e) { // список імен можна вставити одразу, кожне з нового рядка
  var i = e.target, f = i.form, t; if (!f || f.getAttribute('data-form') !== 'add') return; t = (e.clipboardData || window.clipboardData).getData('text'); if (!/\n/.test(t.trim())) return; e.preventDefault(); act('add', { names: names(t), team: f.getAttribute('data-team') });
});
app.addEventListener('change', function (e) {
  var i = e.target, f = i.getAttribute('data-f'), id = i.getAttribute('data-id'), o; if (!f) return;
  if (f === 'photo') { if (i.files[0]) photo(i.files[0], id); i.value = ''; }
  else if (f === 'file') { var r = new FileReader(), file = i.files[0]; i.value = ''; if (!file) return; r.onload = function () { var j; try { j = JSON.parse(r.result); } catch (x) {} if (!j || !j.state) return say('Це не файл шоу'); post('/api/restore', { state: j.state, photos: j.photos, force: true }, KEY).then(function (q) { say(q.ok ? 'Шоу з файлу відкрито' : q.err); }, function () { say('Файл не дійшов. Спробуйте ще раз'); }); }; r.readAsText(file); }
  else if (f === 'title') act('title', { v: i.value });
  else if (f === 'coach') act('coachSet', { id: id, name: i.value });
  else { o = { id: id }; o[f] = i.value; act('set', o); }
});
if (!KEY) login('Введіть пароль, який ви задали в HOST_KEY.');
else {
  link('role=host&key=' + encodeURIComponent(KEY), function (o) { V = o; if (o.no) return login('Цей пароль не підійшов. Перевірте HOST_KEY у налаштуваннях сервера.'); document.title = 'Ведучий: ' + o.t; backup(o); draw(); });
  setInterval(function () { fetch('/api/ping').catch(function () {}); }, 240000); redraw(draw);
}
`
};
// Шрифти Sofia Sans і Sofia Sans Extra Condensed, © 2019 The Sofia Sans Project Authors
// (https://github.com/lettersoup/Sofia-Sans), ліцензія SIL Open Font License 1.1.
const FONTS = {
  'xl.woff2': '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',
  'xc.woff2': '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',
  'tl.woff2': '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',
  'tc.woff2': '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'
};
for (const k in FONTS) FONTS[k] = Buffer.from(FONTS[k], 'base64');

const PAGES = {};
for (const role in JS) {
  const name = { viewer: TITLE, coach: 'Капітан', screen: 'Великий екран', host: 'Ведучий' }[role];
  const raw = Buffer.from('<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>' + name + '</title>' +
    '<meta name="theme-color" content="#000000"><meta property="og:title" content="' + TITLE + '"><meta property="og:description" content="' + (role === 'viewer' ? 'Відкрийте, щоб голосувати' : name) + '">' +
    '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 32 32%27%3E%3Crect width=%2732%27 height=%2732%27 rx=%277%27/%3E%3Cpath d=%27M13 4h6l8 24H5z%27 fill=%27%23ffb91a%27/%3E%3C/svg%3E">' +
    ['xl', 'xc', 'tc'].map(f => '<link rel="preload" href="/f/' + f + '.woff2" as="font" type="font/woff2" crossorigin>').join('') +
    '<style>' + CSS + '</style></head><body data-role="' + role + '"><div id="app"></div><noscript>Увімкніть JavaScript у браузері, щоб голосувати.</noscript><script>' +
    'var GELS=' + JSON.stringify(GELS) + ';\n' + LIB + '\n' + JS[role] + '</script></body></html>', 'utf8');
  PAGES[role] = { raw, gz: zlib.gzipSync(raw) };
}

server.listen(PORT, () => {
  const old = process.env.HOST_KEY ? '' : '   (пароль випадковий; щоб він не змінювався, задайте змінну HOST_KEY)';
  console.log('\nГлядачі:        ' + HOME + '\nВеликий екран:  ' + HOME + '/screen\nВедучий:        ' + HOME + '/host?key=' + encodeURIComponent(KEY) + old + '\n');
});
