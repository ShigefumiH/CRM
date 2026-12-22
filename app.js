/* このファイルの構成（下の部品は、上の部品を使う）
   1. 定数・保存データ・状態     2. ヘルパー     3. 受付のルール     4. 返信文のひな形
   5. CSV・バックアップ          6. 画面         7. 操作のつなぎ込みと起動 */

// ══════════════════════════════════════════════════════════
// 1. 定数・保存データ・状態
// ══════════════════════════════════════════════════════════

const STATUS = ['新規','対応中','予約確定','完了','キャンセル'];
const CHANNELS = ['電話','メール','LINE','フォーム','来店','その他'];
const DURATIONS = [[15,'15分'],[30,'30分'],[45,'45分'],[60,'1時間'],[90,'1時間30分'],[120,'2時間'],[180,'3時間']];
const DEFAULT_DURATION = 60;
const KEY = 'inquiry-desk.v1';
// 保存データを読む（壊れていたら fallback を返す）。関数宣言にして、下の読み込みより先に使えるようにする
function readJSON(key, fallback) { try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback; } catch { return fallback; } }
let items = readJSON(KEY, []);
if (!Array.isArray(items)) items = [];

// 1項目の連絡先を、メール・電話・LINEのどれかに振り分ける（判別できなければ null）
function splitContact(c) {
  if (/^line[:：]\s*/i.test(c)) return { line: c.replace(/^line[:：]\s*/i, '') };
  if (c.includes('@')) return { email: c };
  if (/^[\d\-+() ]{6,}$/.test(c)) return { phone: c };
  return null;
}
// 旧データ（連絡先が1項目）を、メール・電話・LINEの3項目に振り分ける。判別できないものはメモに残す
function migrate(it) {
  if (it.contact === undefined) return it;
  const c = String(it.contact || '').trim(); delete it.contact;
  if (c && !it.email && !it.phone && !it.line) {
    const k = splitContact(c);
    if (k) Object.assign(it, k);
    else it.memo = (it.memo ? it.memo + '\n' : '') + '（旧・連絡先）' + c;
  }
  return it;
}
items.forEach(migrate);

// 返信文の署名（このブラウザにだけ保存する）
const SETTINGS_KEY = 'inquiry-desk.settings.v1';
let SETTINGS = { biz: '', me: '', sig: '' };
Object.assign(SETTINGS, readJSON(SETTINGS_KEY, {}));

// ---- 顧客グループ（社内用） ----
// 受付のデータ（items）とは別に保存する。お客様が入力する受付の中にはグループを持たせない
// names = グループ名の一覧、members = 顧客の目印（メール・電話・LINE・受付id） → グループ名の配列
const CG_KEY = 'inquiry-desk.cgroups.v1', CG_MAX = 20;
let cgroups;
function cleanCg(d) {
  const names = Array.isArray(d && d.names) ? [...new Set(d.names.map(cgName).filter(Boolean))] : [];
  const members = Object.create(null);
  for (const [k, v] of Object.entries((d && d.members) || {})) {
    const a = Array.isArray(v) ? [...new Set(v.map(cgName))].filter(n => names.includes(n)) : [];
    if (a.length) members[k] = a;
  }
  return { names, members };
}
function cgName(s) { return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 20); }
const loadCg = () => { cgroups = cleanCg(readJSON(CG_KEY, {})); };
const saveCg = () => localStorage.setItem(CG_KEY, JSON.stringify(cgroups));
loadCg();
const custKeys = it => [...groupOf(it).flatMap(o => ['i:' + o.id, ...keysOf(o)])];
const cgOf = it => { const has = new Set(custKeys(it).flatMap(k => cgroups.members[k] || [])); return cgroups.names.filter(n => has.has(n)); };
// この顧客（同じ連絡先の受付すべて）のグループを list にする
function setCg(it, list) {
  for (const n of list) if (!cgroups.names.includes(n)) cgroups.names.push(n);
  for (const k of custKeys(it)) { if (list.length) cgroups.members[k] = [...list]; else delete cgroups.members[k]; }
  saveCg();
}
// 名前の変更（to が空なら削除）。同じ名前があれば、まとめる
function renameCg(from, to) {
  cgroups.names = [...new Set(cgroups.names.map(n => n === from ? to : n).filter(Boolean))];
  for (const k in cgroups.members) {
    const a = [...new Set(cgroups.members[k].map(n => n === from ? to : n).filter(Boolean))];
    if (a.length) cgroups.members[k] = a; else delete cgroups.members[k];
  }
  saveCg();
}

// ---- ごみ箱：削除した受付を30日間ためておく ----
const TRASH_KEY = 'inquiry-desk.trash.v1', TRASH_DAYS = 30;
let trash = [];
const saveTrash = () => localStorage.setItem(TRASH_KEY, JSON.stringify(trash));
function loadTrash() {
  const a = readJSON(TRASH_KEY, []); trash = Array.isArray(a) ? a.filter(x => x && x.item && x.item.id) : [];
  const keep = trash.filter(x => x.at >= Date.now() - TRASH_DAYS * 86400e3);   // 30日たったものは自動で消す
  if (keep.length !== trash.length) { trash = keep; saveTrash(); }
}
loadTrash();
function restoreFromTrash(id) {
  const i = trash.findIndex(x => x.item.id === id); if (i < 0) return;
  const [t] = trash.splice(i, 1); saveTrash();
  if (!items.some(x => x.id === t.item.id)) { hist(t.item, 'ごみ箱から戻した'); items.push(t.item); save(); }
  render(); toast(`「${t.item.name}」を戻しました`);
}

let selected = null;      // 選択中のid（'__new__' は新規）
let cardFilter = '';      // 上のタブの絞り込み
let view = 'list';
let presetDate = '', presetTime = '';
// 右側の欄に何を出すか（受付のid、'__new__'、'__trash__' など。null で閉じる）を切り替えて、描き直す
let editing = false;      // 詳細欄が「編集」になっているか（ふだんは読むだけの表示）
function show(id, pre) { editing = false; selected = id; presetDate = (pre && pre.date) || ''; presetTime = (pre && pre.time) || ''; render(); $('panel').scrollTop = 0; }
const MOBILE = matchMedia('(max-width:700px)');                                                    // スマホ表示かどうか（style.css と同じ幅）
const closeMenu = () => { $('menu').open = false; };                                              // 右上のメニューを閉じる
const closeBtn = () => { const b = el('button', null, '閉じる'); b.onclick = () => show(null); return b; };   // 右側の欄の「閉じる」ボタン


// ══════════════════════════════════════════════════════════
// 2. ヘルパー（日付・時間・表示用の小さな関数）
// ══════════════════════════════════════════════════════════

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const pad = n => String(n).padStart(2, '0');
const WD = '日月火水木金土';
// 日付・時刻の書き方は、ここだけで決める（2026-12-19 / 2026-12-19 10:30）
const ymd = d => d.toLocaleDateString('sv');
const stamp = d => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const weekStart = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - x.getDay()); return x; };   // その週の日曜 0:00
const nowStr = () => stamp(new Date());
const todayStr = () => ymd(new Date());
const tomorrowStr = () => ymd(addDays(new Date(), 1));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const save = () => localStorage.setItem(KEY, JSON.stringify(items));

// 経過時間（「3時間前」など）
function ago(s) {
  const d = new Date(String(s || '').replace(' ', 'T') + ':00');
  if (isNaN(d)) return { text: '', mins: 0 };
  const m = Math.max(0, Math.round((Date.now() - d) / 60000));
  const text = m < 1 ? 'たった今' : m < 60 ? `${m}分前` : m < 1440 ? `${Math.floor(m / 60)}時間前` : `${Math.floor(m / 1440)}日前`;
  return { text, mins: m };
}
function fmtRes(d, t) {
  if (!d) return '';
  const x = new Date(d + 'T00:00:00');
  if (isNaN(x)) return `${d} ${t || ''}`;
  return `${x.getMonth() + 1}/${x.getDate()}(${WD[x.getDay()]})${t ? ' ' + t : ''}`;
}

const hist = (it, text) => (it.history ||= []).push({ at: nowStr(), text });
const isOpen = it => !['完了','キャンセル'].includes(it.status);


// ══════════════════════════════════════════════════════════
// 3. 受付のルール（タブ・並び順・状況・予約の重なり・顧客のまとめ）
// ══════════════════════════════════════════════════════════

// 上のタブ（件数つき）。押すとその項目だけを表示する
const TABS = [
  ['', 'すべて', () => true],
  ['新規', '未対応（新規）', i => i.status === '新規'],
  ['対応中', '対応中', i => i.status === '対応中'],
  ['今日', '今日の予約', i => i.type === '予約' && i.resDate === todayStr() && isOpen(i)],
  ['今後', '今後の予約', i => i.type === '予約' && i.resDate > todayStr() && isOpen(i)],
  ['終了', '完了・取消', i => !isOpen(i)],
];
const TAB_PRED = Object.fromEntries(TABS.map(t => [t[0], t[2]]));

// 状況を変える（履歴に残す）
function changeStatus(it, st) {
  if (it.status === st) return;
  hist(it, `状況: ${it.status} → ${st}`); it.status = st; dropResched(it); save();
}

// 並び順：対応が必要な順＝新規・対応中（待たせている順）→予約確定（日時順）→完了→取消
const RANK = { '新規': 0, '対応中': 1, '予約確定': 2, '完了': 3, 'キャンセル': 4 };
const resKey = i => (i.resDate || '9999') + (i.resTime || '');
function sorter(mode) {
  if (mode === 'new') return (a, b) => (b.receivedAt || '').localeCompare(a.receivedAt || '');
  if (mode === 'res') return (a, b) => resKey(a).localeCompare(resKey(b));
  return (a, b) => {
    const ra = RANK[a.status] ?? 5, rb = RANK[b.status] ?? 5;
    if (ra !== rb) return ra - rb;
    if (ra <= 1) return (a.receivedAt || '').localeCompare(b.receivedAt || '');
    if (ra === 2) return resKey(a).localeCompare(resKey(b));
    return (b.receivedAt || '').localeCompare(a.receivedAt || '');
  };
}

// ---- 予約の時間帯と重複判定（所要時間つき） ----
const toMin = t => { if (!t) return null; const [h, m] = String(t).split(':').map(Number); return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null; };
const durOf = it => Number(it.duration) || DEFAULT_DURATION;
const fmtMin = m => `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`;
function span(it) { const s = toMin(it.resTime); return s == null ? null : [s, s + durOf(it)]; }
const endStr = it => { const s = span(it); return s ? fmtMin(s[1]) : ''; };
const rangeStr = it => it.resTime ? `${it.resTime}〜${endStr(it)}` : '';
// 同じ日に時間が重なる予約（時刻が未設定のものは判定できないので対象外）
function conflicts(it) {
  if (it.type !== '予約' || !it.resDate) return [];
  const a = span(it); if (!a) return [];
  return items.filter(o => {
    if (o.id === it.id || o.type !== '予約' || o.resDate !== it.resDate || !isOpen(o)) return false;
    const b = span(o); return b && a[0] < b[1] && b[0] < a[1];
  });
}

// 対応中のまま止まっている受付（最後の動きから3日以上）
const STALE_DAYS = 3;
const lastAct = it => (it.history && it.history.length ? it.history[it.history.length - 1].at : '') || it.receivedAt || '';
const isStale = it => it.status === '対応中' && ago(lastAct(it)).mins >= STALE_DAYS * 1440;

// ---- 顧客のまとめ：メール・電話・LINEのどれかが一致する受付を「同じお客様」とする ----
// 名前だけでは同じ人と決めない（同姓同名の別人を混ぜないため）。名前だけ同じものは「候補」として出し、人が確認する
const nEmail = s => String(s || '').trim().toLowerCase();
const nPhone = s => { let d = String(s || '').replace(/[^\d+]/g, ''); if (d.startsWith('+81')) d = '0' + d.slice(3); return d.replace(/\D/g, ''); };   // 090-1234-5678 も 09012345678 も同じにする
const nLine = s => String(s || '').trim().toLowerCase().replace(/^@/, '');
const nName = s => String(s || '').replace(/[\s\u3000]/g, '').toLowerCase();
function keysOf(it) {
  const k = [], e = nEmail(it.email), p = nPhone(it.phone), l = nLine(it.line);
  if (e) k.push('e:' + e); if (p.length >= 8) k.push('p:' + p); if (l) k.push('l:' + l);
  return k;
}
let GROUPS = {};
function buildGroups() {
  const par = {}, f = x => par[x] === x ? x : (par[x] = f(par[x]));
  items.forEach(i => { par[i.id] = i.id; });
  const u = (a, b) => { if (par[a] !== undefined && par[b] !== undefined) par[f(a)] = f(b); };
  const seen = {};
  for (const it of items) {
    for (const k of keysOf(it)) { if (seen[k]) u(it.id, seen[k]); else seen[k] = it.id; }
    for (const id of it.same || []) u(it.id, id);          // 手で「同じお客様」にしたもの
  }
  const g = {}, of = {};
  for (const it of items) (g[f(it.id)] ||= []).push(it);
  for (const r in g) g[r].forEach(i => { of[i.id] = g[r]; });
  return of;
}
const groupOf = it => GROUPS[it.id] || [it];
const matchTyped = v => { const ks = new Set(keysOf(v)); return ks.size ? items.filter(o => keysOf(o).some(k => ks.has(k))) : []; };


// ══════════════════════════════════════════════════════════
// 4. 返信文のひな形
// ══════════════════════════════════════════════════════════

// ---- 返信文：テンプレートと署名 ----
const jaDate = d => { const x = new Date(d + 'T00:00:00'); return isNaN(x) ? d : `${x.getFullYear()}年${x.getMonth() + 1}月${x.getDate()}日（${WD[x.getDay()]}）`; };
const resWhen = it => it.resDate ? jaDate(it.resDate) + (it.resTime ? ' ' + rangeStr(it) : '') : '【日時を入れてください】';
const greet = () => { const w = [SETTINGS.biz, SETTINGS.me].filter(Boolean).join(' '); return 'お世話になっております。' + (w ? `${w}です。` : ''); };
const sigText = () => {
  const l = [SETTINGS.biz, SETTINGS.me, ...String(SETTINGS.sig || '').split('\n')].map(x => x.trim()).filter(Boolean);
  return l.length ? '\n――――――――――\n' + l.join('\n') + '\n' : '';
};
// 【　】は、人が書き換える場所（送る前に必ず確認する）
const REPLY_TEMPLATES = [
  { id: 'inq', label: '問い合わせへのお礼（受付）', build: it =>
    `${it.name} 様\n\n${greet()}\nこのたびはお問い合わせをいただき、ありがとうございます。\n\n内容を確認のうえ、2営業日以内にあらためてご連絡いたします。\n今しばらくお待ちください。\n` },
  { id: 'book', label: '予約の確認（承りました）', build: it =>
    `${it.name} 様\n\n${greet()}\nこのたびはご予約のお申し込みをいただき、ありがとうございます。\n${it.resDate ? `下記の日時で承りました。\n\n日時: ${resWhen(it)}\n\n` : '日時を確認のうえ、あらためてご連絡いたします。\n\n'}ご都合が変わる場合は、お手数ですがご連絡ください。\n当日をお待ちしております。\n` },
  { id: 'remind', label: '予約の前日リマインド', build: it =>
    `${it.name} 様\n\n${greet()}\nご予約の前日のご案内です。\n\n日時: ${resWhen(it)}\n\nご不明な点があれば、お気軽にご連絡ください。\n当日をお待ちしております。\n` },
  { id: 'change', label: '予約の変更・日程の再調整のお願い', build: it =>
    `${it.name} 様\n\n${greet()}\nご予約の日時について、あらためてご相談させてください。\n恐れ入りますが、下記の候補からご都合のよい日時をお知らせください。\n\n・【候補1】\n・【候補2】\n・【候補3】\n\n上記でご都合がつかない場合は、ご希望をお知らせください。\n` },
  { id: 'late', label: '返信が遅れたお詫び', build: it =>
    `${it.name} 様\n\n${greet()}\nご連絡が遅くなり、申し訳ありません。\nお問い合わせの件は、確認を進めております。\n\n【回答できる日】までに、あらためてご連絡いたします。\n` },
  { id: 'followup', label: 'ご利用後のお礼・フォロー', build: it =>
    `${it.name} 様\n\n${greet()}\n先日はご利用いただき、ありがとうございました。\nその後、ご不明な点やお困りのことはございませんか。\n\nご不明な点があれば、お気軽にご連絡ください。\n` },
  { id: 'decline', label: 'お断り（お引き受けできない）', build: it =>
    `${it.name} 様\n\n${greet()}\nこのたびはご相談をいただき、ありがとうございます。\n検討いたしましたが、誠に恐れ入りますが、今回はお引き受けすることが難しい状況です。【理由があれば一言】\n\nせっかくご連絡をいただいたにもかかわらず、申し訳ありません。\n` },
];
// 日時の変更をお願いしたまま、新しい日時がまだ受付に入っていない
const isRescheduling = it => it.type === '予約' && ['新規', '対応中'].includes(it.status) && !!it.resched && it.resched === `${it.resDate} ${it.resTime}`;
// 状況が先に進んだ・日時が変わったら、変更をお願いした記録は消す（後で同じ日時に戻しても残らないように）
function dropResched(it) { if (it.resched && !isRescheduling(it)) delete it.resched; }
// 返信したあとに進める状況。文面の種類で決める。今のままでよいときは null
function statusAfterReply(it, tplId) {
  const [to, from] = {
    inq: ['対応中', ['新規']],
    late: ['対応中', ['新規']],
    book: it.type === '予約' && it.resDate && !isRescheduling(it) ? ['予約確定', ['新規', '対応中']] : ['対応中', ['新規']],
    change: ['対応中', ['新規', '予約確定']],
    decline: ['キャンセル', ['新規', '対応中', '予約確定']],
  }[tplId] || [null, []];                       // 前日リマインド・ご利用後のお礼は記録だけ
  return from.includes(it.status) ? to : null;
}
// 受付の種類・状況に合う文面を、最初に選んでおく
function defaultTemplate(it) {
  if (it.status === 'キャンセル') return '';      // 断った・取りやめた相手には、文面を自動で選ばない
  if (isRescheduling(it)) return 'change';
  if (it.type === '予約') {
    if (it.status === '完了') return 'followup';
    if (it.status === '予約確定' && it.resDate && it.resDate >= todayStr() && it.resDate <= tomorrowStr()) return 'remind';
    return 'book';
  }
  if (it.status === '完了') return 'followup';
  if (it.status === '新規' && ago(it.receivedAt).mins >= 1440) return 'late';
  return 'inq';
}


// ══════════════════════════════════════════════════════════
// 5. CSV・バックアップ（書き出し・取り込み）
// ══════════════════════════════════════════════════════════

// ---- CSVの取り込み ----
const CSV_HEAD = ['受付日時','受付経路','種別','状況','お名前','メール','電話','LINE','予約日','予約時刻','所要時間(分)','内容','対応メモ','グループ'];
const hnorm = s => String(s || '').replace(/[\s\u3000]/g, '').toLowerCase();
const COLS = {
  name: ['お名前','名前','氏名','顧客名','会社名','name'],
  email: ['メール','メールアドレス','email','e-mail','eメール','mail'],
  phone: ['電話','電話番号','tel','phone','携帯'],
  line: ['line','ライン','lineid','lineの名前'],
  type: ['種別','区分','type'],
  status: ['状況','ステータス','status'],
  receivedAt: ['受付日時','受付日','問い合わせ日','日付','receivedat'],
  channel: ['受付経路','経路','チャネル','流入元'],
  resDate: ['予約日','予約日付'],
  resTime: ['予約時刻','予約時間'],
  duration: ['所要時間(分)','所要時間','duration'],
  body: ['内容','問い合わせ内容','要件','body'],
  memo: ['対応メモ','メモ','備考','memo'],
  cg: ['グループ','顧客グループ','group'],
};
const unq = s => String(s ?? '').replace(/^'(?=[=+\-@\t])/, '');          // 書き出し時に付けた式よけの ' を外す
const normDate = s => { const m = String(s || '').trim().match(/^(\d{4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})/); return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])}` : ''; };
const normTime = s => { const m = String(s || '').trim().match(/(\d{1,2})[:時](\d{2})?/); return m ? `${pad(m[1])}:${pad(m[2] || 0)}` : ''; };
function parseCSV(text, delim) {
  text = text.replace(/^\ufeff/, '');
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(x => x !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); if (row.some(x => x !== '')) rows.push(row); }
  return rows;
}
// Excelで保存したCSVは文字コードがShift_JISのことが多いので、UTF-8で読めなければShift_JISで読む
async function readCsvFile(f) {
  const buf = await f.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('shift_jis').decode(buf); }
}
const itemSig = o => [o.name, nEmail(o.email), nPhone(o.phone), nLine(o.line), o.receivedAt, o.resDate, o.resTime, o.body].map(x => String(x || '').trim()).join('|');
let importState = null;
function buildImport(text, fileName) {
  const first = text.split(/\r?\n/, 1)[0];
  const delim = first.includes(',') ? ',' : (first.includes('\t') ? '\t' : ',');
  const rows = parseCSV(text, delim);
  if (rows.length < 2) throw new Error('データの行がありません（1行目は列の名前にしてください）');
  if (rows.length > 2001) throw new Error('行数が多すぎます（2000件までです）');
  const head = rows[0].map(hnorm), idx = {}, used = new Set();
  for (const [key, names] of Object.entries(COLS)) {
    const i = head.findIndex(h => names.map(hnorm).includes(h));
    if (i >= 0) { idx[key] = i; used.add(i); }
  }
  if (idx.name === undefined) throw new Error('「お名前」の列が見つかりません。1行目の列の名前を確認してください（メニューの「CSVの見本を保存」で形式を確認できます）');
  const ignored = rows[0].filter((h, i) => !used.has(i) && h);
  const mapped = Object.keys(idx).map(k => `${rows[0][idx[k]]}`);
  const have = new Set(items.map(itemSig)), existKeys = new Set(items.flatMap(keysOf)), seen = new Set();
  const st = { fileName, fresh: [], dups: 0, noname: 0, badDate: 0, badMail: 0, matchExisting: 0, ignored, mapped };
  for (const r of rows.slice(1)) {
    const g = k => idx[k] === undefined ? '' : unq(r[idx[k]]).trim();
    const name = g('name'); if (!name) { st.noname++; continue; }
    let email = g('email'), memo = g('memo');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { memo = (memo ? memo + '\n' : '') + `（取り込み時のメール欄: ${email}）`; email = ''; st.badMail++; }
    const rd = g('receivedAt'); let recv = '';
    const d = normDate(rd);
    if (d) { const t = rd.match(/(\d{1,2}):(\d{2})/); recv = `${d} ${t ? pad(t[1]) + ':' + t[2] : '00:00'}`; }
    else { recv = nowStr(); if (rd) st.badDate++; }
    const resDate = normDate(g('resDate')), resTime = normTime(g('resTime')), tv = g('type');
    const type = tv.includes('予約') ? '予約' : (tv ? '問い合わせ' : (resDate ? '予約' : '問い合わせ'));
    const sv = g('status'), cv = g('channel'), dv = Number(g('duration'));
    const dur = type === '予約' && dv > 0 ? DURATIONS.reduce((a, b) => Math.abs(b[0] - dv) < Math.abs(a[0] - dv) ? b : a)[0] : '';
    const it = { id: uid(), type, status: STATUS.includes(sv) ? sv : '新規', channel: cv ? (CHANNELS.includes(cv) ? cv : 'その他') : '', name, email, phone: g('phone'), line: g('line'),
      resDate: type === '予約' ? resDate : '', resTime: type === '予約' ? resTime : '', duration: dur, body: g('body'), memo, receivedAt: recv,
      history: [{ at: recv, text: '受付（CSVから取り込み）' }] };
    const sg = itemSig(it);
    if (have.has(sg) || seen.has(sg)) { st.dups++; continue; }
    seen.add(sg);
    const cg = [...new Set(g('cg').split(/[、,;；]/).map(cgName).filter(Boolean))];
    if (cg.length) it._cg = cg;
    if (keysOf(it).some(k => existKeys.has(k))) st.matchExisting++;
    st.fresh.push(it);
  }
  return st;
}

// CSV（先頭が = + - @ の値は式として解釈されないよう ' を付ける）
const csvCell = v => { let s = String(v ?? '').replace(/\r?\n/g, ' '); if (/^[=+\-@\t]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
function download(name, text, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('csv').onclick = () => {
  closeMenu();
  const lines = [CSV_HEAD.map(csvCell).join(',')].concat(items.map(i => [i.receivedAt,i.channel,i.type,i.status,i.name,i.email,i.phone,i.line,i.resDate,i.resTime,i.type === '予約' ? durOf(i) : '',i.body,i.memo,cgOf(i).join('、')].map(csvCell).join(',')));
  download(`inquiries-${todayStr()}.csv`, '\ufeff' + lines.join('\r\n'), 'text/csv;charset=utf-8');
};
$('exp').onclick = () => { closeMenu(); download(`inquiry-desk-${todayStr()}.json`, JSON.stringify({ app: 'inquiry-desk', version: 1, items, cgroups }, null, 1), 'application/json'); };
$('imp').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; closeMenu(); if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.app !== 'inquiry-desk' || !Array.isArray(d.items)) throw new Error('このツールのバックアップではありません');
    let n = 0;
    for (const s of d.items) {
      if (!s || typeof s.id !== 'string' || items.some(i => i.id === s.id)) continue;
      if (!STATUS.includes(s.status)) s.status = '新規';
      if (!['問い合わせ','予約'].includes(s.type)) s.type = '問い合わせ';
      migrate(s); items.push(s); n++;
    }
    const bk = cleanCg(d.cgroups);
    cgroups.names = [...new Set([...cgroups.names, ...bk.names])];
    for (const [k, v] of Object.entries(bk.members)) cgroups.members[k] = [...new Set([...(cgroups.members[k] || []), ...v])];
    saveCg(); save(); render(); alert(`${n}件を復元しました（既にある受付は上書きしません）`);
  } catch (err) { alert('復元できませんでした: ' + err.message); }
};


// ══════════════════════════════════════════════════════════
// 6. 画面（一覧・右側の欄・カレンダー）
// ══════════════════════════════════════════════════════════

// 画面の下に出る短い通知。label があるときは、押せるボタン（元に戻すなど）が付く
let toastTimer;
function toast(msg, label, fn, ms = 3000) {
  const t = $('toast'); t.replaceChildren(el('span', null, msg));
  if (label) { const b = el('button', null, label); b.type = 'button'; b.onclick = () => { t.hidden = true; fn(); }; t.append(b); }
  t.hidden = false; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, label ? 10000 : ms);
}

// keepPanel=true のときは、入力中の詳細欄を作り直さない（時間表示の自動更新用）
function render(keepPanel) {
  GROUPS = buildGroups();
  renderTabs();
  renderCgFilter();
  const q = $('q').value.trim().toLowerCase(), ft = $('ft').value, fg = $('fg').value;
  const pred = TAB_PRED[cardFilter] || (() => true);
  const rows = items.filter(i =>
    (!q || [i.name, i.email, i.phone, i.line, i.channel, i.body, i.memo, ...cgOf(i)].join(' ').toLowerCase().includes(q)) &&
    (!ft || i.type === ft) && (!fg || cgOf(i).includes(fg)) && pred(i)
  ).sort(sorter($('so').value));
  $('so').style.display = view === 'list' ? '' : 'none';
  $('trash').textContent = trash.length ? `ごみ箱（${trash.length}件）` : 'ごみ箱';
  renderList(rows);
  renderCal(rows);
  const t = $('today'); t.replaceChildren(); renderToday(t);   // 「今日やること」は常に表示
  if (!keepPanel) renderPanel();
}

function renderTabs() {
  const box = $('tabs'); box.replaceChildren();
  for (const [key, label, pred] of TABS) {
    const n = items.filter(pred).length;
    const b = el('button', 'tab' + (cardFilter === key ? ' on' : '') + (key === '新規' && n ? ' alert' : ''));
    b.type = 'button'; b.append(el('span', null, label), el('span', 'n', n));
    b.onclick = () => { cardFilter = key; render(); };
    box.append(b);
  }
}

function renderList(rows) {
  const list = $('list'); list.replaceChildren();
  if (!rows.length) {
    const e = el('div', 'empty', items.length ? '条件に合う受付はありません。' : 'まだ受付がありません。右上の「＋ 新規受付」から始められます。');
    if (!items.length) {
      e.append(document.createElement('br'));
      const b = el('button', null, 'デモデータを入れて見てみる'); b.style.marginTop = '12px'; b.onclick = addDemo; e.append(b);
    }
    list.append(e); return;
  }
  const wrap = el('div', 'tbl'), tb = el('table'), head = el('tr');
  ['状況','お名前','内容','予約日時','連絡先','受付'].forEach(h => head.append(el('th', null, h)));
  tb.append(head);
  const t = todayStr();
  for (const it of rows) {
    const tr = el('tr', `row st-${it.status}` + (it.id === selected ? ' sel' : ''));
    tr.onclick = () => show(it.id);
    // 状況は、行の中で直接変えられる（詳細を開かなくてよい）
    const c1 = el('td');
    const sel = el('select', `stsel s-${it.status}`); STATUS.forEach(s => sel.append(new Option(s, s))); sel.value = it.status;
    sel.title = '押して状況を変える';
    sel.onclick = e => e.stopPropagation();
    sel.onchange = e => { e.stopPropagation(); changeStatus(it, sel.value); render(); toast(`「${it.name}」を「${it.status}」にしました`); };
    c1.append(sel); tr.append(c1);
    const c2 = el('td'), nmEl = el('div', 'nm', it.name), gn = groupOf(it).length - 1;
    if (gn > 0) { const rep = el('span', 'rep', `他${gn}件`); rep.title = '同じ連絡先の受付が他にもあります（詳細で履歴を見られます）'; nmEl.append(rep); }
    c2.append(nmEl, el('div', 'sub', it.type)); cgOf(it).forEach(n => c2.append(el('span', 'cg', n))); tr.append(c2);
    const body = (it.body || '').replace(/\s+/g, ' ');
    tr.append(el('td', body ? '' : 'muted', body ? (body.length > 34 ? body.slice(0, 34) + '…' : body) : '—'));
    const c4 = el('td');
    if (it.type === '予約' && it.resDate) {
      const l = el('div', null, fmtRes(it.resDate, it.resTime) + (it.resTime ? '〜' + endStr(it) : ''));
      if (it.resDate === t && isOpen(it)) l.append(el('span', 'todaytag', '今日'));
      c4.append(l);
      if (conflicts(it).length && isOpen(it)) c4.append(el('div', 'warn', '⚠ 時間が重複'));
    } else c4.append(el('span', 'muted', '—'));
    tr.append(c4);
    const c5 = el('td');
    for (const [k, lab] of [['email','メール'],['phone','電話'],['line','LINE']]) {
      if (it[k]) { const p = el('span', 'pill' + (k === 'line' ? ' line' : ''), lab); p.title = it[k]; c5.append(p); }
    }
    if (!c5.childNodes.length) c5.append(el('span', 'muted', '—'));
    tr.append(c5);
    const a = ago(it.receivedAt), c6 = el('td');
    const late = it.status === '新規' && a.mins >= 1440, stale = isStale(it);
    c6.append(el('div', late || stale ? 'late' : '', late ? `返信待ち ${a.text}` : stale ? `${ago(lastAct(it)).text}から止まっている` : a.text),
      el('div', 'sub', (it.receivedAt || '').slice(5).replace('-', '/') + (it.channel ? ' ・' + it.channel : '')));
    tr.append(c6);
    tb.append(tr);
  }
  wrap.append(tb); list.append(wrap);
}

// ---- 右側 ----
const fld = (text, node) => { const l = el('label', 'fld', text); l.append(node); return l; };
const crow = (text, node) => { const l = el('label', 'crow'); l.append(el('span', null, text), node); return l; };
function input(type, value, name) { const i = el('input'); i.type = type; i.value = value ?? ''; i.name = name; return i; }

function renderToday(p) {
  p.append(el('h2', null, '今日やること'));
  const byRecv = (a, b) => (a.receivedAt || '').localeCompare(b.receivedAt || '');
  const byTime = (a, b) => (a.resTime || '').localeCompare(b.resTime || '');
  const wait = items.filter(TAB_PRED['新規']).sort(byRecv);
  const today = items.filter(TAB_PRED['今日']).sort(byTime);
  const tmr = items.filter(i => i.type === '予約' && i.resDate === tomorrowStr() && isOpen(i)).sort(byTime);
  const stale = items.filter(isStale).sort((a, b) => lastAct(a).localeCompare(lastAct(b)));
  const LIM = 3;
  const sec = (title, arr, meta) => {
    const h = el('h3', null, `${title}（${arr.length}）`); p.append(h);
    if (!arr.length) { h.classList.add('zero'); return; }           // 0件の項目は見出しだけにして場所をとらない
    arr.slice(0, LIM).forEach(it => {
      const b = el('button', 'todo'); b.type = 'button';
      b.append(el('span', 'nm', it.name), el('span', 'sub', meta(it)));
      b.onclick = () => show(it.id);
      p.append(b);
    });
    if (arr.length > LIM) p.append(el('div', 'sub', `ほか${arr.length - LIM}件（上のタブで確認）`));
  };
  sec('返信待ち', wait, it => ago(it.receivedAt).text);
  sec('今日の予約', today, it => it.resTime ? rangeStr(it) : '時間未設定');
  sec('明日の予約', tmr, it => it.resTime ? rangeStr(it) : '時間未設定');
  sec(`${STALE_DAYS}日以上止まっている`, stale, it => ago(lastAct(it)).text + 'から');
  if (!wait.length && !today.length && !stale.length) p.append(el('div', 'sub', '今日対応が必要なものはありません。'));
  else p.append(el('div', 'sub', '名前を押すと、下に詳細が出ます。'));
}

function renderPanel() {
  const p = $('panel'); p.replaceChildren();
  p.hidden = !selected; $('side').classList.toggle('detail', !!selected);
  if (!selected) return;
  if (selected === '__trash__') return renderTrash(p);
  if (selected === '__settings__') return renderSettings(p);
  if (selected === '__import__') return renderImport(p);
  if (selected === '__cgroups__') return renderCgManage(p);
  renderItem(p);
}

// 受付1件の入力欄（新規・編集）。保存は saveItem、削除は deleteItem
function renderItem(p) {
  const isNew = selected === '__new__';
  const it = isNew ? { id: uid(), type: presetDate ? '予約' : '問い合わせ', status: '新規', receivedAt: nowStr(), history: [], resDate: presetDate, resTime: presetDate ? presetTime : '' } : items.find(i => i.id === selected);
  if (!it) { selected = null; return renderPanel(); }
  if (!isNew && !editing) return renderView(p, it);
  const h = el('h2', null, isNew ? '新規受付' : it.name); if (!isNew) { h.append(' '); h.append(el('span', `tag s-${it.status}`, it.status)); }
  p.append(h);
  const type = el('select'); ['問い合わせ','予約'].forEach(x => type.append(new Option(x, x))); type.value = it.type;
  const status = el('select'); STATUS.forEach(x => status.append(new Option(x, x))); status.value = it.status;
  const channel = el('select'); channel.append(new Option('選んでください', '')); CHANNELS.forEach(x => channel.append(new Option(x, x))); channel.value = it.channel || '';
  const name = input('text', it.name, 'name');
  const email = input('email', it.email, 'email'); email.placeholder = 'example@mail.com';
  const phone = input('tel', it.phone, 'phone'); phone.placeholder = '090-0000-0000';
  const line = input('text', it.line, 'line'); line.placeholder = 'LINEの名前 または ID';
  const resDate = input('date', it.resDate, 'resDate'), resTime = input('time', it.resTime, 'resTime');
  const dur = el('select'); DURATIONS.forEach(([v, l]) => dur.append(new Option(l, v))); dur.value = String(it.duration || DEFAULT_DURATION);
  const body = el('textarea'); body.value = it.body || '';
  const memo = el('textarea'); memo.value = it.memo || '';
  const resRow = el('div'); const rr1 = el('div', 'r2'); rr1.append(fld('予約日', resDate), fld('予約時刻', resTime));
  resRow.append(rr1, fld('所要時間', dur));
  const toggle = () => { resRow.style.display = type.value === '予約' ? '' : 'none'; };
  type.onchange = toggle; toggle();
  const r1 = el('div', 'r2'); r1.append(fld('種別', type), fld('状況', status));
  const r2 = el('div', 'r2'); r2.append(fld('お名前', name), fld('受付経路', channel));
  const cbox = el('div', 'cbox'); cbox.append(crow('メール', email), crow('電話', phone), crow('LINE', line));
  const cg = cgPicker(isNew ? [] : cgOf(it));
  p.append(r1, r2, cbox, cg.box, resRow, fld('内容', body), fld('対応メモ（社内用）', memo));
  const warn = el('div', 'warn'); p.append(warn);
  if (isNew) {   // 新規入力中、連絡先が過去の受付と一致したらすぐ知らせる
    const live = el('div'); p.insertBefore(live, warn);
    const upd = () => {
      live.replaceChildren();
      const m = matchTyped({ email: email.value, phone: phone.value, line: line.value });
      if (m.length) live.append(matchBox(`この連絡先の過去の受付があります（${m.length}件）`, m));
    };
    [email, phone, line].forEach(x => x.addEventListener('input', upd));
  }
  const check = () => {
    const tmp = { id: it.id, type: type.value, resDate: resDate.value, resTime: resTime.value, duration: dur.value };
    const c = conflicts(tmp);
    warn.textContent = c.length && isOpen({ status: status.value }) ? `⚠ 時間が重なる予約があります：${c.map(x => `${x.name} 様（${rangeStr(x)}）`).join('、')}` : '';
  };
  [type, status, resDate, resTime, dur].forEach(x => x.addEventListener('change', check)); check();

  const act = el('div', 'actions');
  const saveBtn = el('button', 'primary', '保存');
  saveBtn.onclick = () => saveItem(it, isNew, { type, status, channel, name, email, phone, line, resDate, resTime, dur, body, memo, cg });
  act.append(saveBtn);
  const close = isNew ? closeBtn() : el('button', null, 'やめる');
  if (!isNew) close.onclick = () => { editing = false; renderPanel(); $('panel').scrollTop = 0; };
  act.append(close); p.append(act);
}

// 受付1件の「読む画面」。大事な順に、日時 → 内容 → 連絡先 → グループ → 過去の受付 → 対応履歴
function renderView(p, it) {
  const sec = (title, ...nodes) => { const d = el('div', 'vsec'); d.append(el('h3', null, title), ...nodes); p.append(d); };
  const text = v => el('div', v ? 'vtext' : 'vtext muted', v || 'なし');
  const h = el('h2', 'vname', it.name); p.append(h);
  const top = el('div', 'vtop');
  const st = el('select', `stsel s-${it.status}`); STATUS.forEach(x => st.append(new Option(x, x))); st.value = it.status;
  st.setAttribute('aria-label', '状況');
  st.onchange = () => { changeStatus(it, st.value); render(); toast(`状況を「${it.status}」にしました`); };
  top.append(st, el('span', 'sub', [it.type, it.channel, it.receivedAt && '受付 ' + it.receivedAt].filter(Boolean).join(' ・ ')));
  p.append(top);
  const act = el('div', 'vact');
  const ed = el('button', 'primary', '編集する'); ed.onclick = () => { editing = true; renderPanel(); $('panel').scrollTop = 0; };
  const reply = el('button', null, '返信文を作る'); reply.onclick = () => showReply(it);
  act.append(ed, reply, closeBtn()); p.append(act);
  if (it.type === '予約') {
    const when = el('div', 'vwhen', it.resDate ? fmtRes(it.resDate) + (it.resTime ? ' ' + rangeStr(it) : '（時間未設定）') : '日時未設定');
    const c = conflicts(it);
    sec('予約日時', when, ...(c.length && isOpen(it) ? [el('div', 'warn', `⚠ 時間が重なる予約があります：${c.map(x => `${x.name} 様（${rangeStr(x)}）`).join('、')}`)] : []));
  }
  sec('内容', text(it.body));
  sec('対応メモ（社内用）', text(it.memo));
  const ct = el('dl', 'vcontact');
  [['メール', it.email], ['電話', it.phone], ['LINE', it.line]].forEach(([k, v]) => { if (v) ct.append(el('dt', null, k), el('dd', null, v)); });
  const mb = contactLinks(it);
  sec('連絡先', ...(ct.childNodes.length ? [ct] : [text('')]), ...(mb ? [mb] : []));
  const tags = cgOf(it), tg = el('div'); tags.forEach(n => tg.append(el('span', 'cg', n)));
  sec('顧客グループ（社内用）', tags.length ? tg : text(''));
  const hb = customerBox(it); if (hb) p.append(hb);
  if (it.history?.length) {
    const ol = el('ol', 'vhist');
    it.history.slice().reverse().forEach(x => { const li = el('li'); li.append(el('time', null, x.at), el('div', null, x.text)); ol.append(li); });
    sec('対応履歴', ol);
  }
  const del = el('button', 'danger', '削除'); del.onclick = () => deleteItem(it);
  const foot = el('div', 'vfoot'); foot.append(del); p.append(foot);
}

// 入力欄の内容を保存する（別のタブで内容が変わっていても、いま保存されている最新の受付に重ねる）
function saveItem(it, isNew, f) {
  const { type, status, channel, name, email, phone, line, resDate, resTime, dur, body, memo, cg } = f;
  if (!name.value.trim()) { alert('お名前を入れてください'); return; }
  const em = email.value.trim();
  if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) { alert('メールアドレスの形式を確認してください'); return; }
  if (!em && !phone.value.trim() && !line.value.trim() && !confirm('連絡先（メール・電話・LINE）が空です。このまま保存しますか？')) return;
  // 別のタブで内容が変わっていても、いま保存されている最新の受付に重ねて保存する
  let tgt = it;
  if (!isNew) { const cur = items.find(i => i.id === it.id); if (cur) tgt = cur; else items.push(tgt); }
  const sig = o => JSON.stringify([o.type, o.status, o.channel, o.name, o.email, o.phone, o.line, o.resDate, o.resTime, o.duration, o.body, o.memo]);
  const prev = isNew ? null : { sig: sig(tgt), status: tgt.status, resDate: tgt.resDate, resTime: tgt.resTime, duration: tgt.duration };
  const rsv = type.value === '予約';
  Object.assign(tgt, { type: type.value, status: status.value, channel: channel.value, name: name.value.trim(), email: em, phone: phone.value.trim(), line: line.value.trim(),
    resDate: rsv ? resDate.value : '', resTime: rsv ? resTime.value : '', duration: rsv ? Number(dur.value) : '',
    body: body.value.trim(), memo: memo.value.trim() });
  dropResched(tgt);
  if (isNew) { items.push(tgt); hist(tgt, '受付'); }
  else {
    const n0 = (tgt.history || []).length;
    if (prev.status !== tgt.status) hist(tgt, `状況: ${prev.status} → ${tgt.status}`);
    if (prev.resDate !== tgt.resDate || prev.resTime !== tgt.resTime || prev.duration !== tgt.duration) hist(tgt, `予約日時を変更: ${tgt.resDate} ${rangeStr(tgt)}`.trim());
    // 状況や日時以外（メモなど）を直したときも、「動きがあった」として記録する
    if ((tgt.history || []).length === n0 && prev.sig !== sig(tgt)) hist(tgt, '内容を更新');
  }
  save();
  // グループは、この画面で変えたときだけ書き換える（連絡先が一致した既存のお客様の分は残す）
  GROUPS = buildGroups();
  const picked = cg.value();
  if (isNew) { if (picked.length) setCg(tgt, [...new Set([...cgOf(tgt), ...picked])]); }
  else setCg(tgt, cg.changed() ? picked : cgOf(tgt));
  show(tgt.id);
  toast(isNew ? '受付を追加しました' : '保存しました');
}

// 受付を削除する。消す前に確認を出し、消した受付は、ごみ箱に30日間残る（メニューからいつでも戻せる）
function deleteItem(it) {
  if (!confirm(`「${it.name}」の受付を削除しますか？\n（ごみ箱に${TRASH_DAYS}日間残り、あとから戻せます）`)) return;
  const idx = items.findIndex(i => i.id === it.id); if (idx < 0) return;
  const [gone] = items.splice(idx, 1); selected = null; save();
  trash.unshift({ item: gone, at: Date.now() }); saveTrash(); render();
  toast(`「${gone.name}」をごみ箱に入れました`, '元に戻す', () => restoreFromTrash(gone.id));
}

// スマホ表示で出す「電話する」「メールする」（PCでは隠す）
function contactLinks(it) {
  const box = el('div', 'mob'), add = (label, href) => { const a = el('a', null, label); a.href = href; box.append(a); };
  const tel = String(it.phone || '').replace(/[^\d+]/g, '');
  if (tel.length >= 8) add('電話する', 'tel:' + tel);
  if (it.email) add('メールする', 'mailto:' + encodeURIComponent(it.email).replace(/%40/g, '@'));
  return box.childNodes.length ? box : null;
}

// 詳細欄の「顧客グループ」。押して付け外しし、「保存」で反映する
function cgPicker(current) {
  const picked = new Set(current), names = [...cgroups.names];
  const box = el('div', 'cgbox'), h = el('h4', null, '顧客グループ'); h.append(el('span', null, '社内用・お客様には見せません'));
  const list = el('div', 'cglist'), add = el('div', 'cgadd');
  const inp = el('input'); inp.placeholder = '新しいグループ名（「保存」で登録）'; inp.maxLength = 20; inp.setAttribute('aria-label', '新しいグループ名');
  const draw = () => {
    list.replaceChildren();
    names.forEach(n => {
      const b = el('button', picked.has(n) ? 'on' : '', n); b.type = 'button'; b.setAttribute('aria-pressed', picked.has(n));
      b.onclick = () => { picked.has(n) ? picked.delete(n) : picked.add(n); draw(); };
      list.append(b);
    });
  };
  const addName = () => {
    const n = cgName(inp.value); inp.value = ''; if (!n) return;
    if (!names.includes(n)) { if (names.length >= CG_MAX) { alert(`グループは${CG_MAX}個までです`); return; } names.push(n); }
    picked.add(n); draw();
  };
  inp.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addName(); } };
  add.append(inp); box.append(h, list, add); draw();
  return {
    box,
    value: () => { addName(); return names.filter(n => picked.has(n)); },   // 入力した名前は「保存」で登録する
    changed: () => picked.size !== current.length || current.some(n => !picked.has(n)),
  };
}

// 一覧の上の「グループ」絞り込み
function renderCgFilter() {
  const s = $('fg'), cur = s.value;
  s.replaceChildren(new Option('グループ：すべて', ''));
  cgroups.names.forEach(n => s.append(new Option('グループ：' + n, n)));
  s.value = cgroups.names.includes(cur) ? cur : '';
}

// ---- 顧客グループの管理（名前の追加・変更・削除） ----
function renderCgManage(p) {
  p.append(el('h2', null, '顧客グループの管理'));
  p.append(el('div', 'sub', '社内用の分類です。返信文には入りません。お客様への割り当ては、受付の詳細で行います。'));
  const top = el('div', 'cgadd'); top.style.margin = '10px 0';
  const inp = el('input'); inp.placeholder = '新しいグループ名'; inp.maxLength = 20;
  const add = el('button', 'primary', '追加');
  add.onclick = () => {
    const n = cgName(inp.value); if (!n) return;
    if (cgroups.names.includes(n)) { toast('同じ名前のグループがあります'); return; }
    if (cgroups.names.length >= CG_MAX) { alert(`グループは${CG_MAX}個までです`); return; }
    cgroups.names.push(n); saveCg(); render(); toast(`「${n}」を追加しました`);
  };
  inp.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) add.onclick(); };
  top.append(inp, add); p.append(top);
  const customers = [...new Set(Object.values(GROUPS))];
  if (!cgroups.names.length) p.append(el('div', 'empty', 'グループはまだありません。'));
  for (const n of cgroups.names) {
    const row = el('div', 'trow'), info = el('div');
    info.append(el('div', 'nm', n), el('div', 'sub', `${customers.filter(g => cgOf(g[0]).includes(n)).length}人`));
    const b = el('div', 'b');
    const ren = el('button', null, '名前を変える');
    ren.onclick = () => {
      const to = cgName(prompt('新しいグループ名', n)); if (!to || to === n) return;
      if (cgroups.names.includes(to) && !confirm(`「${to}」はすでにあります。2つをまとめますか？`)) return;
      renameCg(n, to); render(); toast('名前を変えました');
    };
    const del = el('button', 'danger', '削除');
    del.onclick = () => {
      if (!confirm(`グループ「${n}」を削除しますか？\n（お客様と受付は消えません）`)) return;
      renameCg(n, ''); render(); toast('グループを削除しました');
    };
    b.append(ren, del); row.append(info, b); p.append(row);
  }
  const act = el('div', 'actions'); act.append(closeBtn()); p.append(act);
}
$('cgmanage').onclick = () => { closeMenu(); show('__cgroups__'); };

// 返信文（下書き）。送信はしない。コピーして自分のメール・LINEで送る
function showReply(it, tplId) {
  const p = $('panel'); p.replaceChildren();
  let cur = tplId || defaultTemplate(it), edited = false;
  const tplSel = el('select'); REPLY_TEMPLATES.forEach(t => tplSel.append(new Option(t.label, t.id))); if (!cur) tplSel.prepend(new Option('（文面を選んでください）', ''));
  tplSel.value = cur;
  const ways = [it.email && `メール: ${it.email}`, it.phone && `電話: ${it.phone}`, it.line && `LINE: ${it.line}`].filter(Boolean);
  p.append(el('h2', null, '返信文（下書き）'), el('div', 'sub', ways.length ? '連絡先 → ' + ways.join(' ／ ') : '連絡先が未入力です'));
  const mk = id => { const t = REPLY_TEMPLATES.find(x => x.id === id); return t ? t.build(it) + sigText() : ''; };
  const ta = el('textarea'); ta.value = mk(cur); ta.style.minHeight = '250px';
  const hint = el('div', 'warn');
  const chk = () => {
    hint.textContent = !cur && it.status === 'キャンセル' ? 'キャンセルの受付です。返信する場合は、文面の種類を選んでください。'
      : isRescheduling(it) && (cur === 'book' || cur === 'remind') ? '日時の変更をお願い中で、予約日時は前のままです。日時が変わる場合は、新しい日時を受付に入れてから送ってください。'
      : ta.value.includes('【') ? '【　】の部分は、送る前に書き換えてください。' : '';
  };
  ta.oninput = () => { edited = true; chk(); };
  tplSel.onchange = () => {
    if (edited && !confirm('文面を書き直しています。選んだ種類の文面に置き換えてよいですか？')) { tplSel.value = cur; return; }
    cur = tplSel.value; ta.value = mk(cur); edited = false; chk(); labelDone();
  };
  chk();
  const tw = fld('文面の種類', tplSel); tw.style.marginTop = '10px';
  p.append(tw, ta, hint);
  if (!SETTINGS.biz && !SETTINGS.me && !SETTINGS.sig) p.append(el('div', 'sub', '署名が未設定です。「⋯ メニュー → 返信文の署名を設定」で入れられます。'));
  p.append(el('div', 'sub', 'ここでは送信しません。内容を直してコピーし、普段のメールやLINEで送ってください。送ったあとは「返信した」を押すと状況が進みます。'));
  const act = el('div', 'actions');
  const cp = el('button', 'primary', 'コピー');
  cp.onclick = async () => {
    if (ta.value.includes('【') && !confirm('【　】が残っています。このままコピーしますか？')) return;
    try { await navigator.clipboard.writeText(ta.value); cp.textContent = 'コピーしました'; } catch { ta.select(); cp.textContent = '選択しました（Ctrl+C）'; }
  };
  // 返信したあとの状況は、選んでいる文面の種類に合わせる。ボタンにも行き先を出す
  const done = el('button', 'accent');
  const keepsOldDate = () => cur === 'book' && isRescheduling(it);
  const labelDone = () => { const to = statusAfterReply(it, cur); done.textContent = keepsOldDate() ? '返信した（元の日時で予約確定にする）' : to ? `返信した（${to}にする）` : '返信した（記録だけ残す）'; };
  labelDone();
  done.onclick = () => {
    let to = statusAfterReply(it, cur);
    if (keepsOldDate()) {
      if (!confirm(`お客様は、前の日時（${resWhen(it)}）のままでよいと返事をしましたか？\nOKを押すと、この日時で予約確定にします。`)) return;
      to = '予約確定';
    }
    // 変更をお願いした時点の日時を覚えておく（同じ日時のまま予約確定にしないため）
    if (cur === 'change' && it.type === '予約' && it.resDate && ['新規', '対応中', '予約確定'].includes(it.status)) it.resched = `${it.resDate} ${it.resTime}`;
    if (to) changeStatus(it, to);
    hist(it, '返信した'); save(); show(it.id); toast('返信を記録しました');
  };
  const back = el('button', null, '戻る'); back.onclick = renderPanel;
  act.append(cp, done, back); p.append(act);
}

// ---- 返信文の署名設定 ----
function renderSettings(p) {
  p.append(el('h2', null, '返信文の設定'));
  p.append(el('div', 'sub', '返信文の最後に付く署名です。空の項目は入りません。この設定はこのブラウザにだけ保存されます。'));
  const biz = el('input'); biz.value = SETTINGS.biz || ''; biz.placeholder = '屋号・会社名';
  const me = el('input'); me.value = SETTINGS.me || ''; me.placeholder = 'お名前';
  const sig = el('textarea'); sig.value = SETTINGS.sig || ''; sig.placeholder = '例）営業時間 10:00〜18:00（土日祝は休み）';
  const mt = el('div'); mt.style.marginTop = '10px';
  p.append(mt, fld('屋号・会社名', biz), fld('お名前', me), fld('そのほか（営業時間・連絡先など。1行ずつ）', sig));
  const act = el('div', 'actions');
  const ok = el('button', 'primary', '保存');
  ok.onclick = () => {
    SETTINGS = { biz: biz.value.trim(), me: me.value.trim(), sig: sig.value.trim() };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(SETTINGS)); toast('署名を保存しました');
  };
  const close = closeBtn();
  act.append(ok, close); p.append(act);
}

function renderImport(p) {
  const s = importState; if (!s) { selected = null; return renderPanel(); }
  p.append(el('h2', null, 'CSVの取り込み（確認）'), el('div', 'sub', `ファイル: ${s.fileName}`));
  const box = el('div', 'hbox'); box.style.marginTop = '10px';
  const li = (t, cls) => box.append(el('div', cls, t));
  li(`取り込む: ${s.fresh.length}件`, 'nm');
  if (s.dups) li(`すでにあるのでスキップ: ${s.dups}件`, 'sub');
  if (s.noname) li(`お名前が空なのでスキップ: ${s.noname}件`, 'sub');
  if (s.matchExisting) li(`今ある受付と連絡先が一致: ${s.matchExisting}件（取り込むと「他○件」としてまとまります）`, 'sub');
  if (s.badDate) li(`受付日時を読めず、取り込んだ時刻にするもの: ${s.badDate}件`, 'sub');
  if (s.badMail) li(`メールの形式が不明で、メモに回すもの: ${s.badMail}件`, 'sub');
  p.append(box);
  p.append(el('div', 'sub', `読み取った列: ${s.mapped.join('、')}`));
  if (s.ignored.length) p.append(el('div', 'sub', `取り込まない列: ${s.ignored.join('、')}`));
  if (s.fresh.length) {
    const pv = el('div', 'hbox'); pv.style.marginTop = '10px'; pv.append(el('h4', null, `先頭の${Math.min(5, s.fresh.length)}件（取り込み前の確認用）`));
    s.fresh.slice(0, 5).forEach(it => {
      const row = el('div', 'hlink'), l = el('span', null, `${it.name}（${it.type}・${it.status}）`);
      const r = el('span', 'sub', [it.email && 'メール', it.phone && '電話', it.line && 'LINE'].filter(Boolean).join('・') || '連絡先なし');
      row.append(l, r); pv.append(row);
    });
    p.append(pv);
  }
  const act = el('div', 'actions');
  if (s.fresh.length) {
    const ok = el('button', 'primary', `${s.fresh.length}件を取り込む`);
    ok.onclick = () => {
      const ids = new Set(s.fresh.map(x => x.id));
      const before = JSON.stringify(cgroups), tagged = [];
      s.fresh.forEach(x => { if (x._cg) { tagged.push([x, x._cg]); delete x._cg; } items.push(x); });
      GROUPS = buildGroups(); tagged.forEach(([x, cg]) => setCg(x, [...new Set([...cgOf(x), ...cg])]));
      save(); importState = null; selected = null; render();
      toast(`${ids.size}件を取り込みました`, '取り込みを取り消す', () => {
        items = items.filter(x => !ids.has(x.id)); cgroups = cleanCg(JSON.parse(before)); saveCg(); save(); render(); toast('取り込みを取り消しました');
      });
    };
    act.append(ok);
  }
  const cancel = el('button', null, 'やめる'); cancel.onclick = () => { importState = null; selected = null; render(); };
  act.append(cancel); p.append(act);
}

function matchBox(title, list) {
  const box = el('div', 'hbox'); box.append(el('h4', null, title));
  const sorted = list.slice().sort((a, b) => (b.receivedAt || '').localeCompare(a.receivedAt || ''));
  sorted.slice(0, 5).forEach(o => {
    const r = el('button', 'hrow'); r.type = 'button';
    const l1 = el('div', 'l1');
    l1.append(el('span', `tag s-${o.status}`, o.status),
      el('span', null, `${(o.receivedAt || '').slice(0, 10).replace(/-/g, '/')} ${o.type}` + (o.type === '予約' && o.resDate ? `（${fmtRes(o.resDate, o.resTime)}）` : '')));
    const snip = [o.body, o.memo && `メモ: ${o.memo}`].filter(Boolean).join(' ／ ').replace(/\s+/g, ' ');
    r.append(l1, el('div', 'l2', snip || '（内容なし）'));
    r.onclick = () => show(o.id);
    box.append(r);
  });
  if (sorted.length > 5) box.append(el('div', 'sub', `ほか${sorted.length - 5}件（上の検索で名前を入れると探せます）`));
  return box;
}
function linkSame(a, b) {
  (a.same ||= []); (b.same ||= []);
  if (!a.same.includes(b.id)) a.same.push(b.id);
  if (!b.same.includes(a.id)) b.same.push(a.id);
  hist(a, `同じお客様として関連づけ: ${b.name}`); hist(b, `同じお客様として関連づけ: ${a.name}`);
  save(); render(); toast('同じお客様として関連づけました');
}
function unlinkSame(a, b) {
  a.same = (a.same || []).filter(x => x !== b.id); b.same = (b.same || []).filter(x => x !== a.id);
  hist(a, `関連づけを解除: ${b.name}`); hist(b, `関連づけを解除: ${a.name}`);
  save(); render(); toast('関連づけを外しました');
}
// 詳細画面の上に出す「このお客様の履歴」と「同じ名前の候補」
function customerBox(it) {
  const grp = groupOf(it), others = grp.filter(o => o.id !== it.id);
  const cand = items.filter(o => o.id !== it.id && !grp.some(x => x.id === o.id) && nName(o.name) && nName(o.name) === nName(it.name));
  if (!others.length && !cand.length) return null;
  const wrap = el('div');
  if (others.length) {
    wrap.append(matchBox(`同じお客様の過去の受付（${others.length}件）`, others));
    for (const id of it.same || []) {
      const o = items.find(x => x.id === id); if (!o) continue;
      const row = el('div', 'hlink'); row.append(el('span', 'sub', `手で関連づけ: ${o.name}`));
      const b = el('button', null, '外す'); b.onclick = () => unlinkSame(it, o); row.append(b); wrap.lastChild.append(row);
    }
  }
  if (cand.length) {
    const box = el('div', 'hbox cand');
    box.append(el('h4', null, `同じ名前の別の受付（${cand.length}件）— 連絡先が違うので、別人の可能性があります`));
    cand.slice(0, 4).forEach(o => {
      const row = el('div', 'hlink'); const info = el('span', null, `${(o.receivedAt || '').slice(0, 10).replace(/-/g, '/')} ${o.type}・${o.status}`);
      const b = el('button', null, '同じお客様にする'); b.onclick = () => linkSame(it, o);
      row.append(info, b); box.append(row);
    });
    wrap.append(box);
  }
  return wrap;
}

function renderTrash(p) {
  p.append(el('h2', null, 'ごみ箱'));
  p.append(el('div', 'sub', `削除した受付は${TRASH_DAYS}日間ここに残り、そのあと自動で消えます。お客様の情報が入っているので、不要になったら「完全に削除」で消してください。`));
  if (!trash.length) p.append(el('div', 'empty', 'ごみ箱は空です。'));
  for (const x of trash) {
    const it = x.item, left = Math.max(0, Math.ceil((x.at + TRASH_DAYS * 86400e3 - Date.now()) / 86400e3));
    const row = el('div', 'trow'), info = el('div');
    info.append(el('div', 'nm', it.name), el('div', 'sub', `${it.type}・${it.status}・削除 ${ago(stamp(new Date(x.at))).text}・あと${left}日で自動削除`));
    const b = el('div', 'b');
    const back = el('button', 'accent', '戻す'); back.onclick = () => restoreFromTrash(it.id);
    const gone = el('button', 'danger', '完全に削除');
    gone.onclick = () => {
      if (!confirm(`「${it.name}」を完全に削除しますか？\n（もう戻せません）`)) return;
      trash = trash.filter(y => y !== x); saveTrash(); render(); toast('完全に削除しました');
    };
    b.append(back, gone); row.append(info, b); p.append(row);
  }
  const act = el('div', 'actions');
  if (trash.length) {
    const all = el('button', 'danger', 'ごみ箱を空にする');
    all.onclick = () => {
      if (!confirm(`ごみ箱の${trash.length}件をすべて完全に削除しますか？\n（もう戻せません）`)) return;
      trash = []; saveTrash(); render(); toast('ごみ箱を空にしました');
    };
    act.append(all);
  }
  const close = closeBtn();
  act.append(close); p.append(act);
}

// ---- カレンダー（月・週）。一覧と同じ絞り込みが効く ----
const cal = { y: new Date().getFullYear(), m: new Date().getMonth() };
const wk = { start: weekStart(new Date()) };

// 予約の札。名前を省略せず、2行まで見せる
function evFor(it) {
  const dup = conflicts(it).length && isOpen(it);
  const b = el('button', `ev s-${it.status}` + (it.id === selected ? ' sel' : ''));
  b.append(el('span', 't', (dup ? '⚠ ' : '') + (it.resTime ? rangeStr(it) : '時間未設定')), el('span', 'n', it.name));
  b.title = `${it.status}｜${it.name}${it.resTime ? '｜' + rangeStr(it) : ''}`;
  b.onclick = e => { e.stopPropagation(); show(it.id); };
  return b;
}
function goWeek(d) { wk.start = weekStart(d); view = 'week'; render(); }
function renderCal(rows) {
  const w = $('calwrap'); w.replaceChildren();
  $('list').hidden = view !== 'list'; w.hidden = view === 'list';
  $('vl').classList.toggle('on', view === 'list'); $('vc').classList.toggle('on', view === 'cal'); $('vw').classList.toggle('on', view === 'week');
  if (view !== 'list' && MOBILE.matches) return renderAgenda(w, rows);
  if (view === 'week') return renderWeek(w, rows);
  if (view !== 'cal') return;
  const move = n => { const d = new Date(cal.y, cal.m + n, 1); cal.y = d.getFullYear(); cal.m = d.getMonth(); render(); };
  const bar = el('div', 'calbar');
  const prev = el('button', null, '‹ 前月'); prev.onclick = () => move(-1);
  const next = el('button', null, '翌月 ›'); next.onclick = () => move(1);
  const now = el('button', null, '今月'); now.onclick = () => { const d = new Date(); cal.y = d.getFullYear(); cal.m = d.getMonth(); render(); };
  bar.append(prev, el('b', null, `${cal.y}年${cal.m + 1}月`), next, now); w.append(bar);
  const byDate = {}; let undated = 0;
  for (const it of rows) { if (it.type !== '予約') continue; if (!it.resDate) { undated++; continue; } (byDate[it.resDate] ||= []).push(it); }
  const grid = el('div', 'calgrid');
  ['日','月','火','水','木','金','土'].forEach((d, i) => grid.append(el('div', 'dow' + (i === 0 ? ' sun' : i === 6 ? ' sat' : ''), d)));
  const lead = new Date(cal.y, cal.m, 1).getDay(), dim = new Date(cal.y, cal.m + 1, 0).getDate();
  const total = Math.ceil((lead + dim) / 7) * 7, t = todayStr(), MAXEV = 3;
  for (let i = 0; i < total; i++) {
    const d = new Date(cal.y, cal.m, 1 - lead + i), ds = ymd(d);
    const cell = el('div', 'day' + (d.getMonth() !== cal.m ? ' out' : '') + (ds === t ? ' today' : '') + (ds < t ? ' past' : ''));
    cell.append(el('div', 'num' + (d.getDay() === 0 ? ' sun' : d.getDay() === 6 ? ' sat' : ''), String(d.getDate())));
    cell.onclick = () => show('__new__', { date: ds });
    const evs = (byDate[ds] || []).sort((a, b) => (a.resTime || '').localeCompare(b.resTime || ''));
    evs.slice(0, MAXEV).forEach(it => cell.append(evFor(it)));
    if (evs.length > MAXEV) {
      const m = el('button', 'more', `ほか ${evs.length - MAXEV}件を週表示で見る`); m.type = 'button';
      m.onclick = e => { e.stopPropagation(); goWeek(d); };
      cell.append(m);
    }
    grid.append(cell);
  }
  w.append(grid);
  w.append(el('div', 'calnote', '日付の空きをクリックすると、その日の予約を新規登録できます。⚠は時間が重なる予約です。' + (undated ? `　日付が未設定の予約が${undated}件あります（一覧で確認）。` : '')));
}

// ---- スマホ用：月・週を、日ごとの予定リストで見せる ----
function renderAgenda(w, rows) {
  const week = view === 'week';
  const days = week ? Array.from({ length: 7 }, (_, i) => addDays(wk.start, i))
    : Array.from({ length: new Date(cal.y, cal.m + 1, 0).getDate() }, (_, i) => new Date(cal.y, cal.m, i + 1));
  const move = n => {
    if (week) wk.start = addDays(wk.start, n * 7);
    else { const d = new Date(cal.y, cal.m + n, 1); cal.y = d.getFullYear(); cal.m = d.getMonth(); }
    render();
  };
  const bar = el('div', 'calbar');
  const prev = el('button', null, week ? '‹ 前週' : '‹ 前月'); prev.onclick = () => move(-1);
  const next = el('button', null, week ? '翌週 ›' : '翌月 ›'); next.onclick = () => move(1);
  const now = el('button', null, week ? '今週' : '今月');
  now.onclick = () => { const d = new Date(); wk.start = weekStart(d); cal.y = d.getFullYear(); cal.m = d.getMonth(); render(); };
  const title = week ? `${fmtRes(ymd(days[0]))}〜${fmtRes(ymd(days[6]))}` : `${cal.y}年${cal.m + 1}月`;
  bar.append(prev, el('b', null, title), next, now); w.append(bar);
  const t = todayStr(); let shown = 0;
  for (const d of days) {
    const ds = ymd(d);
    const evs = rows.filter(i => i.type === '予約' && i.resDate === ds).sort((a, b) => (a.resTime || '').localeCompare(b.resTime || ''));
    if (!week && !evs.length && ds !== t) continue;       // 月は、予約のある日と今日だけ
    const box = el('div', 'agday' + (ds === t ? ' today' : '')), head = el('div', 'aghead');
    const add = el('button', null, '＋ 予約'); add.onclick = () => show('__new__', { date: ds });
    head.append(el('span', null, fmtRes(ds) + (ds === t ? '　今日' : '')), add); box.append(head);
    if (evs.length) evs.forEach(it => box.append(evFor(it))); else box.append(el('div', 'sub', '予約はありません'));
    w.append(box); shown++;
  }
  if (!shown) w.append(el('div', 'empty', 'この月の予約はありません。'));
  const add = el('button', null, '＋ 日付を選んで予約を追加'); add.onclick = () => show('__new__', { date: ymd(days[0]) }); w.append(add);
}
MOBILE.addEventListener('change', () => render(true));

// ---- 週表示：予約の長さがそのまま見える時間割 ----
const HH = 48, H0 = 8, H1 = 21;   // 1時間の高さ(px)、表示は8:00〜21:00
// 同じ時間にかかる予約を、横に並べて重ならないようにする
function layoutDay(evs) {
  const out = []; let cluster = [], clusterEnd = -1;
  const flush = () => {
    if (!cluster.length) return;
    const lanes = [];
    cluster.forEach(x => { let i = lanes.findIndex(end => end <= x.vs); if (i < 0) { i = lanes.length; lanes.push(0); } lanes[i] = x.ve; x.lane = i; });
    cluster.forEach(x => { x.lanes = lanes.length; out.push(x); }); cluster = [];
  };
  for (const x of evs.sort((a, b) => a.vs - b.vs || a.ve - b.ve)) {
    if (cluster.length && x.vs >= clusterEnd) flush();
    clusterEnd = cluster.length ? Math.max(clusterEnd, x.ve) : x.ve;
    cluster.push(x);
  }
  flush(); return out;
}
function renderWeek(w, rows) {
  const move = n => { wk.start = addDays(wk.start, n); render(); };
  const days = [...Array(7)].map((_, i) => addDays(wk.start, i));
  const fmt = d => `${d.getMonth() + 1}/${d.getDate()}`;
  const bar = el('div', 'calbar');
  const prev = el('button', null, '‹ 前週'); prev.onclick = () => move(-7);
  const next = el('button', null, '翌週 ›'); next.onclick = () => move(7);
  const now = el('button', null, '今週'); now.onclick = () => { wk.start = weekStart(new Date()); render(); };
  bar.append(prev, el('b', null, `${days[0].getFullYear()}年 ${fmt(days[0])}〜${fmt(days[6])}`), next, now); w.append(bar);

  const byDay = {}, unsched = {};
  for (const it of rows) {
    if (it.type !== '予約' || !it.resDate) continue;
    const s = span(it);
    if (!s) { (unsched[it.resDate] ||= []).push(it); continue; }
    const vs = Math.min(Math.max(s[0], H0 * 60), H1 * 60 - 30);          // 表示上の開始（8時前は8時、20:30以降は20:30に寄せる）
    const ve = Math.min(Math.max(s[1], vs + 30), H1 * 60);               // 表示上の終了（最低30分ぶんの高さ）
    (byDay[it.resDate] ||= []).push({ it, vs, ve });
  }
  const t = todayStr(), grid = el('div', 'tt');
  grid.style.setProperty('--hh', HH + 'px');
  grid.append(el('div', 'hd corner', ''));
  days.forEach(d => { const ds = ymd(d); grid.append(el('div', 'hd' + (d.getDay() === 0 ? ' sun' : d.getDay() === 6 ? ' sat' : '') + (ds === t ? ' today' : ''), `${fmt(d)}（${WD[d.getDay()]}）`)); });
  if (days.some(d => unsched[ymd(d)])) {
    grid.append(el('div', 'unl', '時間未設定'));
    days.forEach(d => {
      const ds = ymd(d), cell = el('div', 'un' + (ds === t ? ' today' : ''));
      (unsched[ds] || []).forEach(it => cell.append(evFor(it)));
      grid.append(cell);
    });
  }
  const axis = el('div', 'axis'); axis.style.height = (H1 - H0) * HH + 'px';
  for (let h = H0; h < H1; h++) { const s = el('span', null, `${h}:00`); s.style.top = ((h - H0) * HH + 2) + 'px'; axis.append(s); }
  grid.append(axis);
  const nowD = new Date(), nowMin = nowD.getHours() * 60 + nowD.getMinutes();
  days.forEach(d => {
    const ds = ymd(d), col = el('div', 'col' + (ds === t ? ' today' : ''));
    col.style.height = (H1 - H0) * HH + 'px';
    col.onclick = e => {                                     // 空きをクリック → その時刻（30分きざみ）で新規登録
      const y = (e.clientY - col.getBoundingClientRect().top) / (parseFloat(getComputedStyle(document.body).zoom) || 1);
      show('__new__', { date: ds, time: fmtMin(H0 * 60 + Math.max(0, Math.floor(y / (HH / 2))) * 30) });
    };
    for (const x of layoutDay(byDay[ds] || [])) {
      const it = x.it, dup = conflicts(it).length && isOpen(it);
      const h = (x.ve - x.vs) / 60 * HH - 2, one = h < 44;
      const b = el('button', `blk s-${it.status}` + (one ? ' one' : '') + (it.id === selected ? ' sel' : ''));
      b.style.top = ((x.vs - H0 * 60) / 60 * HH + 1) + 'px'; b.style.height = h + 'px';
      b.style.left = `calc(${x.lane / x.lanes * 100}% + 1px)`; b.style.width = `calc(${100 / x.lanes}% - 3px)`;
      // 横に並ぶときは幅が狭いので、時間は開始だけにして、名前を折り返して全部見せる
      b.append(el('span', 't', (dup ? '⚠ ' : '') + (one || x.lanes > 1 ? it.resTime : rangeStr(it))), el('span', 'n', it.name));
      if (x.lanes > 1) b.classList.add('narrow');
      b.title = `${it.status}｜${it.name}｜${rangeStr(it)}`;
      b.onclick = e => { e.stopPropagation(); show(it.id); };
      col.append(b);
    }
    if (ds === t && nowMin >= H0 * 60 && nowMin < H1 * 60) { const nl = el('div', 'nowline'); nl.style.top = ((nowMin - H0 * 60) / 60 * HH) + 'px'; col.append(nl); }
    grid.append(col);
  });
  w.append(grid);
  w.append(el('div', 'calnote', '予約の長さがそのまま枠の高さになります。同じ時間の予約は横に並びます（⚠は時間の重なり）。空いているところをクリックすると、その時刻で新規登録できます。8時前は8時、21時以降は20:30の枠に寄せて表示します。'));
}


// ══════════════════════════════════════════════════════════
// 7. 操作のつなぎ込みと起動
// ══════════════════════════════════════════════════════════

// ---- 操作 ----
$('new').onclick = () => show('__new__');
$('trash').onclick = () => { closeMenu(); show('__trash__'); };
$('settings').onclick = () => { closeMenu(); show('__settings__'); };
$('csvtpl').onclick = () => {
  closeMenu();
  const sample = ['2026-12-01 10:30','メール','問い合わせ','新規','山田 太郎（架空の例）','taro@example.com','090-0000-0000','','','','','料金について知りたい','','常連、法人'];
  download('inquiry-desk-sample.csv', '\ufeff' + [CSV_HEAD, sample].map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
};
$('impcsv').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; closeMenu(); if (!f) return;
  try {
    if (f.size > 3 * 1024 * 1024) throw new Error('ファイルが大きすぎます（3MBまでです）');
    importState = buildImport(await readCsvFile(f), f.name); show('__import__');
  } catch (err) { alert('取り込めませんでした: ' + err.message); }
};
$('vl').onclick = () => { view = 'list'; render(); };
$('vc').onclick = () => { view = 'cal'; render(); };
$('vw').onclick = () => { view = 'week'; render(); };
['q', 'ft', 'fg', 'so'].forEach(id => $(id).addEventListener('input', render));
document.addEventListener('click', e => { if (!$('menu').contains(e.target)) closeMenu(); });

// 開きっぱなしでも、「3時間前」や「今日」が古くならないように1分ごとに更新する（入力中の詳細欄は触らない）
const refreshTime = () => { if (!document.hidden && !document.activeElement?.closest?.('#list')) render(true); };
setInterval(refreshTime, 60000);
document.addEventListener('visibilitychange', refreshTime);

// 別のタブで保存されたら、こちらにも反映する（古い内容で上書きしてしまうのを防ぐ）
window.addEventListener('storage', e => {
  if (e.key === TRASH_KEY) { loadTrash(); render(selected !== '__trash__' && !!selected); return; }
  if (e.key === CG_KEY) { loadCg(); render(selected !== '__cgroups__' && !!selected); return; }
  if (e.key !== KEY) return;
  try { const a = JSON.parse(e.newValue || '[]'); if (!Array.isArray(a)) return; items = a; items.forEach(migrate); } catch { return; }
  if (selected && !selected.startsWith('__') && !items.some(i => i.id === selected)) selected = null;
  render(!!selected); toast('別のタブでの変更を反映しました');
});

// デモデータ（すべて架空）
function addDemo() {
  closeMenu();
  const d = n => ymd(addDays(new Date(), n));
  const mk = (type, status, name, contact, body, resDate, resTime, agoH, channel, duration) => {
    const rs = stamp(new Date(Date.now() - agoH * 3600e3));
    return { id: uid(), type, status, name, ...splitContact(contact), body, memo: '', channel: channel || '', duration: duration || '', resDate: resDate || '', resTime: resTime || '', receivedAt: rs, history: [{ at: rs, text: '受付' }] };
  };
  items.push(
    mk('予約','新規','山田 花子（架空）','hanako@example.com','初回相談を希望します。',d(0),'14:00',1,'フォーム',60),
    mk('予約','予約確定','佐藤 一郎（架空）','090-0000-0000','継続のご相談です。',d(0),'14:30',20,'電話',90),
    mk('問い合わせ','新規','鈴木 商店（架空）','suzuki@example.com','料金と対応エリアを教えてください。','','',30,'メール'),
    mk('問い合わせ','対応中','田中 美咲（架空）','LINE:misaki_t','資料を送っていただけますか。','','',30,'LINE'),
    mk('予約','予約確定','高橋 健（架空）','kenta@example.com','オンラインでの相談を希望します。',d(2),'10:30',48,'メール',60),
    mk('予約','完了','伊藤 由美（架空）','yumi@example.com','前回の続きのご相談。',d(-3),'16:00',120,'来店',60),
    mk('問い合わせ','キャンセル','中村 工務店（架空）','nakamura@example.com','見積もり依頼（その後不要に）。','','',200,'メール'),
    mk('予約','予約確定','森 さくら（架空）','sakura@example.com','来週の打ち合わせの確認です。',d(1),'11:00',6,'LINE',60),
    mk('問い合わせ','対応中','小林 設計（架空）','kobayashi@example.com','見積もりの件、返答待ちです。','','',24 * 5,'メール'),
    // 同じお客様の過去の受付（メールが同じ）
    mk('予約','完了','山田 花子（架空）','hanako@example.com','前回の初回相談。補助金の話が中心でした。',d(-10),'10:00',24 * 10,'電話',60),
    // 電話番号の書き方が違っても、同じお客様になる
    mk('予約','完了','佐藤 一郎（架空）','09000000000','前回のご相談（電話番号の書き方が違う例）。',d(-14),'10:00',24 * 14,'電話',60),
    // 名前は同じだが連絡先が違う（別人かもしれない候補の例）
    mk('問い合わせ','完了','山田 花子（架空）','yamada.other@example.com','別の山田さんからの問い合わせ（別人の例）。','','',24 * 20,'メール')
  );
  save(); render();
}
$('demo').onclick = () => { if (items.length && !confirm('デモデータを追加します（今ある受付は残ります）')) return; addDemo(); };


// デモデータだけを消す（名前の末尾が「（架空）」の受付）。ごみ箱に入るので、戻せる
const isDemo = it => /（架空(の例)?）$/.test(it.name || '');
$('demodel').onclick = () => {
  closeMenu();
  const gone = items.filter(isDemo);
  if (!gone.length) { toast('デモデータはありません'); return; }
  if (!confirm(`名前に「（架空）」が付く受付 ${gone.length}件を削除しますか？\n（ごみ箱に${TRASH_DAYS}日間残り、あとから戻せます）`)) return;
  const ids = new Set(gone.map(x => x.id)), at = Date.now();
  items = items.filter(x => !ids.has(x.id)); selected = null; save();
  trash.unshift(...gone.map(item => ({ item, at }))); saveTrash(); render();
  toast(`デモデータ${gone.length}件をごみ箱に入れました`, '元に戻す', () => {
    trash = trash.filter(x => !ids.has(x.item.id)); saveTrash();
    items.push(...gone.filter(g => !items.some(x => x.id === g.id))); save(); render(); toast('元に戻しました');
  });
};

// 文字の大きさ（大・中・小）。選んだ大きさはこのブラウザに覚えておく
const FS_KEY = 'inquiry-desk.fontsize.v1';
function setFontSize(v) {
  if (v !== 'm' && v !== 'l') v = 's';
  document.documentElement.dataset.fs = v;
  document.querySelectorAll('.fsize button').forEach(b => {
    b.classList.toggle('on', b.dataset.fs === v); b.setAttribute('aria-pressed', b.dataset.fs === v);
  });
  try { localStorage.setItem(FS_KEY, v); } catch {}
}
document.querySelectorAll('.fsize button').forEach(b => b.onclick = () => setFontSize(b.dataset.fs));
let savedFs = 's'; try { savedFs = localStorage.getItem(FS_KEY); } catch {}
setFontSize(savedFs);

// 起動：最初の描き直し
render();

