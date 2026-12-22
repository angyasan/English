// edits.txt（アプリの編集モードから送られた依頼。1行に1つの JSON）を index.html に反映する
//   {"op":"edit","type":"toeic","match":{"jp":"…","en":"…"},"set":{"jp":"…","en":"…","reading":"…","searchReading":"…"}}
//   {"op":"delete","type":"toeic","match":{"jp":"…","en":"…"}}
//   {"op":"move","type":"toeic","match":{"jp":"…","en":"…"},"after":{"jp":"…","en":"…"} | null}   null は一番上
//   {"op":"add","type":"toeic","item":{"jp":"…","en":"…","reading":"","searchReading":""},"after":{…} | null}
// 単語は1行に1つ書かれている前提。見つからない依頼は飛ばして記録だけ残す
const fs = require('fs');
const vm = require('vm');

const EDITS_PATH = 'edits.txt';
const HTML_PATH = 'index.html';
const TYPES = ['others', 'various', 'verbs', 'nouns', 'adverbs', 'adjectives', 'tenses',
  'pronouns', 'prepositions', 'conjunctions', 'nsfw', 'toeic'];
const KEY_ORDER = ['jp', 'en', 'reading', 'searchReading', 'example', 'exampleJp'];

function parseEntry(line) {
  const t = line.trim().replace(/,\s*$/, '');
  if (!t.startsWith('{') || !t.endsWith('}')) return null;
  try {
    const obj = vm.runInNewContext('(' + t + ')');
    return obj && typeof obj.en === 'string' && typeof obj.jp === 'string' ? obj : null;
  } catch (e) {
    return null;
  }
}

function serialize(obj, indent) {
  const keys = [...KEY_ORDER.filter(k => k in obj), ...Object.keys(obj).filter(k => !KEY_ORDER.includes(k))];
  return indent + '{ ' + keys.map(k => `${k}: ${JSON.stringify(obj[k])}`).join(', ') + ' },';
}

// 各カテゴリの「type: [」の行から閉じ「]」の行まで
function categoryRange(lines, type) {
  const start = lines.findIndex(l => new RegExp(`^\\s*${type}:\\s*\\[\\s*$`).test(l));
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i++) if (/^\s*\],?\s*$/.test(lines[i])) return { start, end: i };
  return null;
}

function entriesOf(lines, type) {
  const r = categoryRange(lines, type);
  if (!r) return [];
  const out = [];
  for (let i = r.start + 1; i < r.end; i++) {
    const obj = parseEntry(lines[i]);
    if (obj) out.push({ idx: i, obj });
  }
  return out;
}

function findEntry(lines, type, match) {
  const types = type && TYPES.includes(type) ? [type, ...TYPES.filter(t => t !== type)] : TYPES;
  for (const t of types) {
    const hit = entriesOf(lines, t).find(e => e.obj.jp === match.jp && e.obj.en === match.en);
    if (hit) return { ...hit, type: t };
  }
  return null;
}

function indentOf(line) {
  return (line.match(/^\s*/) || [''])[0] || '    ';
}

// 指定した単語の下（after が null なら一番上）に1行入れる
function insertAt(lines, type, after, line) {
  if (after) {
    const ref = entriesOf(lines, type).find(e => e.obj.jp === after.jp && e.obj.en === after.en);
    if (ref) { lines.splice(ref.idx + 1, 0, line); return true; }
  }
  const r = categoryRange(lines, type);
  if (!r) return false;
  lines.splice(r.start + 1, 0, line);
  return after == null;
}

// 読みと例文を AI に作ってもらう
function askAI(jp, en, type) {
  return require('./process-inbox').classifyEntry(jp, en, type);
}

function setExample(obj, ai) {
  if (!ai.example?.length) return;
  obj.example = ai.example;
  obj.exampleJp = ai.exampleJp;
}

async function main() {
  if (!fs.existsSync(EDITS_PATH)) return console.log('edits.txt がありません。');
  const ops = fs.readFileSync(EDITS_PATH, 'utf8').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    try { return JSON.parse(l); } catch (e) { console.log('読めない行を飛ばします:', l); return null; }
  }).filter(Boolean);
  if (ops.length === 0) return console.log('edits.txt は空です。');

  const lines = fs.readFileSync(HTML_PATH, 'utf8').split('\n');
  const done = [], skipped = [];

  for (const op of ops) {
    const label = `${op.op} ${op.match ? op.match.en : op.item ? op.item.en : ''}`;
    if (op.op === 'edit' || op.op === 'delete' || op.op === 'move') {
      const hit = findEntry(lines, op.type, op.match || {});
      if (!hit) { skipped.push(label + '（単語が見つからない）'); continue; }
      if (op.op === 'delete') {
        lines.splice(hit.idx, 1);
      } else if (op.op === 'edit') {
        const obj = { ...hit.obj };
        const oldEn = obj.en;
        for (const [k, v] of Object.entries(op.set || {})) {
          if (!['jp', 'en', 'reading', 'searchReading'].includes(k) || typeof v !== 'string') continue;
          const value = v.trim();
          if (k === 'searchReading' && (!value || value === (op.set.reading ?? obj.reading))) delete obj.searchReading;
          else if (value || k === 'reading') obj[k] = value;
        }
        // 英語が変わったら例文も作り直す（「その他」は自分で書いた例文があるのでそのまま。作れなければ前のを残す）
        if (obj.en !== oldEn && hit.type !== 'others' && process.env.ANTHROPIC_API_KEY) {
          setExample(obj, await askAI(obj.jp, obj.en, hit.type));
        }
        lines[hit.idx] = serialize(obj, indentOf(lines[hit.idx]));
      } else {
        const [line] = lines.splice(hit.idx, 1);
        if (!insertAt(lines, hit.type, op.after, line)) skipped.push(label + '（移動先が見つからず一番上へ）');
      }
      done.push(label);
    } else if (op.op === 'add') {
      const item = op.item || {};
      const type = TYPES.includes(op.type) ? op.type : null;
      if (!type || !item.jp || !item.en) { skipped.push(label + '（品詞か日本語・英語がない）'); continue; }
      if (findEntry(lines, type, item)) { skipped.push(label + '（もうある）'); continue; }
      let reading = (item.reading || '').trim();
      let searchReading = (item.searchReading || '').trim();
      let ai = {};
      if (process.env.ANTHROPIC_API_KEY) {
        ai = await askAI(item.jp, item.en, type);
        if (!reading) {
          reading = ai.reading || '';
          if (!searchReading) searchReading = ai.searchReading || '';
        }
      }
      const obj = { jp: item.jp.trim(), en: item.en.trim(), reading };
      if (searchReading && searchReading !== reading) obj.searchReading = searchReading;
      setExample(obj, ai);
      const r = categoryRange(lines, type);
      const sample = r ? entriesOf(lines, type)[0] : null;
      const line = serialize(obj, sample ? indentOf(lines[sample.idx]) : '    ');
      if (!insertAt(lines, type, op.after, line)) skipped.push(label + '（追加位置が見つからず一番上へ）');
      done.push(label);
    } else {
      skipped.push(label + '（不明な依頼）');
    }
  }

  fs.writeFileSync(HTML_PATH, lines.join('\n'), 'utf8');
  fs.writeFileSync(EDITS_PATH, '', 'utf8');
  console.log('反映した依頼:\n' + done.join('\n'));
  if (ops.some(op => op.op === 'add' || op.op === 'edit')) console.log('\n' + require('./process-inbox').usageSummary());
  if (skipped.length) console.log('\n注意:\n' + skipped.join('\n'));
}

if (require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
}

module.exports = { parseEntry, entriesOf, categoryRange };
