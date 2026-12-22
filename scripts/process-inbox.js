const fs = require('fs');

const INBOX_PATH = 'inbox.txt';
const HTML_PATH = 'index.html';

// 各カテゴリの「既存の」終端コメント（コード内にすでに存在するもの）
const CATEGORY_MARKERS = {
  others: 'その他そのたそのほかsonota',
  various: '色々いろいろiroiro',
  verbs: '動詞どうしdousi',
  nouns: '名詞めいしmeisi',
  adverbs: '副詞ふくしhukushifukusi',
  adjectives: '形容詞けいようしkeiyousi',
  tenses: '時制じせいzisei',
  prepositions: '前置詞ぜんちしzentisi',
  conjunctions: '接続詞せつぞくしsetuzokusi',
  nsfw: 'だめーダメーdame',
  pronouns: '代名詞だいめいしdaimeisi',
  toeic: 'TOEICとーいっくtoeic',
};
// AI に選ばせる品詞（TOEIC は品詞ではないので、inbox で「TOEIC」と書いたときだけ入れる）
const CATEGORY_LIST = Object.keys(CATEGORY_MARKERS).filter(c => c !== 'toeic');

// ブロックの1行目にこれを単独で書くと、それ以降のブロックは
// 次に別のラベルが出てくるまでずっとそのカテゴリに確定される（漢字・ひらがな両対応）
const JAPANESE_LABEL_TO_KEY = {
  'その他': 'others', 'そのた': 'others',
  '色々': 'various', 'いろいろ': 'various',
  '動詞': 'verbs', 'どうし': 'verbs',
  '名詞': 'nouns', 'めいし': 'nouns',
  '副詞': 'adverbs', 'ふくし': 'adverbs',
  '形容詞': 'adjectives', 'けいようし': 'adjectives',
  '時制': 'tenses', 'じせい': 'tenses',
  '前置詞': 'prepositions', 'ぜんちし': 'prepositions',
  '接続詞': 'conjunctions', 'せつぞくし': 'conjunctions',
  'ダメー': 'nsfw', 'だめー': 'nsfw',
  'TOEIC': 'toeic', 'toeic': 'toeic', 'とーいっく': 'toeic',
  '代名詞': 'pronouns', 'だいめいし': 'pronouns',
};
// これを書くと、以降はまたAIの自動判定に戻る
const AUTO_LABELS = ['自動', 'AI', 'auto'];

// AI の使用量（トークン数）を数えて、最後に料金の目安を記録に出す
// Claude Haiku 5.5 の料金：入力 $0.10 / 出力 $0.50（100万トークンあたり、プロンプト10万トークン以下）
const PRICE_PER_MTOK = { input: 0.10, output: 0.50 };
const YEN_PER_DOLLAR = 150; // 目安の為替レート
const usageTotals = { calls: 0, input: 0, output: 0 };

function addUsage(usage) {
  if (!usage) return;
  usageTotals.calls++;
  usageTotals.input += (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  usageTotals.output += usage.output_tokens || 0;
}

function usageSummary() {
  if (!usageTotals.calls) return 'AIの使用：なし';
  const dollars = (usageTotals.input * PRICE_PER_MTOK.input + usageTotals.output * PRICE_PER_MTOK.output) / 1e6;
  return `AIの使用：${usageTotals.calls}回 / 入力 ${usageTotals.input} トークン・出力 ${usageTotals.output} トークン` +
    ` / 約 $${dollars.toFixed(5)}（約 ${(dollars * YEN_PER_DOLLAR).toFixed(2)} 円、1ドル${YEN_PER_DOLLAR}円で計算）`;
}

// 例文として使えるか（英語の文に日本語が混ざっていない・訳が日本語・TOEIC の訳に英字がない）
function validExample(example, exampleJp, category) {
  const ja = /[ぁ-んァ-ヶ一-龠]/;
  if (typeof example !== 'string' || typeof exampleJp !== 'string') return false;
  if (!example.trim() || ja.test(example) || !ja.test(exampleJp)) return false;
  return !(category === 'toeic' && /[A-Za-zＡ-Ｚａ-ｚ]/.test(exampleJp));
}

// fixedCategory：入れる品詞が決まっているときに渡す（例文の雰囲気を合わせるため）
async function classifyEntry(jp, en, fixedCategory = null) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      // Claude Haiku 5.5：考える時間（thinking）は最初から入るので、短い判定向けに effort を low にし、
      // 考えた分も max_tokens に数えられるため余裕を持たせる
      model: 'claude-haiku-5-5',
      max_tokens: 2048,
      output_config: { effort: 'low' },
      system:
        '英単語帳に新しい単語を追加するための判定を行います。' +
        `以下のカテゴリのうち最も適切なものを1つ選び、` +
        `英語表現のカタカナ読みを2種類と、例文を1つ生成してください。` +
        `reading は表示用で、アメリカ英語の実際の発音に近いカタカナ（音のつながりや脱落も反映。` +
        `例: I got it→アイ ガラリッ, information→インファメイション, problem→プラブレム, right→ライッ）。` +
        `searchReading は検索用で、日本で一般的なカタカナ表記（例: information→インフォメーション, problem→プロブレム）。` +
        `単語の区切りは半角スペースにすること。` +
        `example はその英語表現を使った短く自然な英文（5〜10語くらい、やさしい単語で、日本語訳の意味で使う）、` +
        `exampleJp はその自然な日本語訳（与えられた日本語訳の言葉をなるべく使う）。` +
        `性的な単語の例文は、露骨な描写をせず、言葉の説明や事実を述べる文にすること。` +
        (fixedCategory === 'toeic' ? `TOEIC用の単語なので、例文は仕事・店・旅行などTOEICに出そうな場面にし、exampleJp には英字を一切使わないこと。` : '') +
        `カテゴリ一覧: ${CATEGORY_LIST.join(', ')}` +
        `（others=その他の表現・構文・言い回し, various=日常会話フレーズ・決まり文句, ` +
        `verbs=動詞・動作を表す表現（英語が複数単語の熟語/句動詞でも、日本語訳が動作を表すなら動詞）, ` +
        `nouns=名詞・物や概念（英語が動詞としても使える単語でも、日本語訳が物や概念を指すなら名詞）, ` +
        `adverbs=副詞, adjectives=形容詞, tenses=時間・時制表現, prepositions=前置詞, ` +
        `conjunctions=接続詞, nsfw=性的な内容, pronouns=代名詞）` +
        '判定は英単語の形ではなく、日本語訳が表す意味・品詞を最優先すること。' +
        '出力は必ずJSONのみ。他の文字は一切含めないこと。' +
        '形式: {"category":"verbs","reading":"カタカナ","searchReading":"カタカナ","example":"English sentence.","exampleJp":"日本語訳。"}',
      messages: [
        { role: 'user', content: `日本語: ${jp}\n英語: ${en}` },
      ],
    }),
  });
  const data = await res.json();
  addUsage(data.usage);

  if (!res.ok) {
    console.log(`APIエラー (status ${res.status}):`, JSON.stringify(data));
    return { category: null, reading: '' };
  }

  // 先頭に thinking のブロックが来ることがあるので、text のブロックを探して読む
  if (data.stop_reason === 'refusal') console.log('AIが判定を断りました:', jp, '/', en);
  const textBlock = (data.content || []).find(b => b.type === 'text');
  const text = textBlock?.text?.trim() || '{}';
  const cleaned = text.replace(/```json|```/g, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    const hasExample = validExample(parsed.example, parsed.exampleJp, fixedCategory);
    return {
      category: CATEGORY_LIST.includes(parsed.category) ? parsed.category : null,
      reading: parsed.reading || '',
      searchReading: parsed.searchReading || '',
      example: hasExample ? [parsed.example.trim()] : [],
      exampleJp: hasExample ? [parsed.exampleJp.trim()] : [],
    };
  } catch (e) {
    console.log('AIの返答をJSONとして解析できませんでした:', text);
    return { category: null, reading: '' };
  }
}

function escapeForJs(str) {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function toJsArray(arr) {
  return '[' + arr.map(s => `"${escapeForJs(s)}"`).join(', ') + ']';
}

async function main() {
  if (!fs.existsSync(INBOX_PATH)) {
    console.log('inbox.txt が見つかりません。終了します。');
    return;
  }
  const raw = fs.readFileSync(INBOX_PATH, 'utf8').trim();
  if (!raw) {
    console.log('inbox.txt は空です。終了します。');
    return;
  }

  // 空行1つ以上でブロックに分割。ブロック内はさらに行に分割。
  const blocks = raw
    .split(/\n\s*\n+/)
    .map(b => b.split('\n').map(l => l.trim()).filter(Boolean))
    .filter(lines => lines.length > 0);

  let html = fs.readFileSync(HTML_PATH, 'utf8');
  const processed = [];
  const skipped = [];
  let stickyCategory = null; // nullなら常にAI判定

  for (const lines of blocks) {
    // ブロックが1行だけ かつ ラベルなら、状態を更新して次のブロックへ
    if (lines.length === 1) {
      const only = lines[0];
      if (JAPANESE_LABEL_TO_KEY[only]) {
        stickyCategory = JAPANESE_LABEL_TO_KEY[only];
        continue;
      }
      if (AUTO_LABELS.includes(only)) {
        stickyCategory = null;
        continue;
      }
      skipped.push(`1行だけのブロックがラベルとして認識できません: ${only}`);
      continue;
    }

    // ブロックの先頭行がラベルなら、そのブロック内だけ有効なカテゴリとして扱う
    let linesForEntry = lines;
    let blockCategory = stickyCategory;
    if (JAPANESE_LABEL_TO_KEY[lines[0]]) {
      blockCategory = JAPANESE_LABEL_TO_KEY[lines[0]];
      stickyCategory = blockCategory;
      linesForEntry = lines.slice(1);
    } else if (AUTO_LABELS.includes(lines[0])) {
      blockCategory = null;
      stickyCategory = null;
      linesForEntry = lines.slice(1);
    }

    if (linesForEntry.length < 2) {
      skipped.push(`日本語/英語が足りないブロック: ${lines.join(' / ')}`);
      continue;
    }

    // 「その他」以外は、余った行を単なる追加エントリ(2行ずつ)として扱う。
    // 「その他」のときだけ、余った行を例文(exampleJp/example)として扱う。
    const isOthersBlock = blockCategory === 'others';
    const entryGroups = [];
    if (isOthersBlock) {
      entryGroups.push(linesForEntry);
    } else {
      for (let i = 0; i + 1 < linesForEntry.length; i += 2) {
        entryGroups.push([linesForEntry[i], linesForEntry[i + 1]]);
      }
      if (linesForEntry.length % 2 !== 0) {
        skipped.push(`行数が奇数のため最後の1行を無視: ${linesForEntry[linesForEntry.length - 1]}`);
      }
    }

    for (const groupLines of entryGroups) {
    const jp = groupLines[0];
    const en = groupLines[1];
    let rest = groupLines.slice(2);
    if (rest.length % 2 !== 0) {
      skipped.push(`例文の行数が奇数のため最後の1行を無視: ${jp}`);
      rest = rest.slice(0, -1);
    }
    let exampleJp = [];
    let example = [];
    for (let i = 0; i < rest.length; i += 2) {
      exampleJp.push(rest[i]);
      example.push(rest[i + 1]);
    }

    const result = await classifyEntry(jp, en, blockCategory);
    // 例文が書かれていなければ、AI が作ったものを入れる
    if (!example.length && result.example?.length) ({ example, exampleJp } = result);
    const category = blockCategory || result.category;
    const reading = result.reading;
    // 検索用の読みは、表示用と違うときだけ入れる
    const searchPart = result.searchReading && result.searchReading !== reading
      ? `, "searchReading": "${escapeForJs(result.searchReading)}"` : '';

    if (!category) {
      skipped.push(`カテゴリ判定失敗: ${jp} / ${en}`);
      continue;
    }

    const markerText = CATEGORY_MARKERS[category];
    const markerFull = `<!-- ${markerText} -->`;
    if (!html.includes(markerFull)) {
      skipped.push(`${HTML_PATH}内に目印(${markerFull})が見つからず: ${jp}`);
      continue;
    }

    let entryLine;
    if (example.length > 0) {
      entryLine =
        `      { "jp": "${escapeForJs(jp)}", "en": "${escapeForJs(en)}", ` +
        `"reading": "${escapeForJs(reading)}"${searchPart}, "example": ${toJsArray(example)}, ` +
        `"exampleJp": ${toJsArray(exampleJp)} },`;
    } else {
      entryLine = `      { "jp": "${escapeForJs(jp)}", "en": "${escapeForJs(en)}", "reading": "${escapeForJs(reading)}"${searchPart} },`;
    }

    html = html.replace(markerFull, () => `${entryLine}\n${markerFull}`); // 例文の「$」が特別扱いされないよう関数で渡す
    processed.push(`[${category}] ${jp} / ${en} (${reading})${example.length ? ` 例文${example.length}件` : ''}`);
    }
  }

  fs.writeFileSync(HTML_PATH, html, 'utf8');
  fs.writeFileSync(INBOX_PATH, '', 'utf8');

  console.log('追加したエントリ:\n' + processed.join('\n'));
  console.log('\n' + usageSummary());
  if (skipped.length) {
    console.log('\nスキップしたエントリ:\n' + skipped.join('\n'));
  }
}

// apply-edits.js からも読みを作るのに使う
module.exports = { classifyEntry, usageSummary };

if (require.main === module) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
