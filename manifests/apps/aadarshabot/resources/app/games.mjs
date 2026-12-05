// Jokes, games and canned replies. Pure functions with per-chat state in memory:
// a pod restart only forgets running games and scores, which is fine for a fun bot.

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export const JOKES = [
  'शिक्षक: "होमवर्क किन गरेनौ?"\nविद्यार्थी: "सर, बत्ती गएको थियो।"\nशिक्षक: "अनि मोबाइलमा TikTok कसरी हेर्यौ?"\nविद्यार्थी: "त्यो त इन्भर्टरमा चल्छ नि सर 😎"',
  'काठमाडौंको ट्राफिकमा फसेको मान्छेले Google Maps खोल्यो।\nGoogle Maps: "हिँडेरै जानुहोस्, बरु छिटो पुग्नुहुन्छ" 🚶‍♂️',
  'आमा: "छोरा, उठ! घाम टाउकोमा आइपुग्यो!"\nछोरा: "ठीक छ आमा, घामलाई पनि भन्नु, म पनि ढिलो आउँछु भनेर" 😴',
  'केटा: "तिमी मेरो लागि के गर्न सक्छौ?"\nकेटी: "म तिम्रो लागि मोमो छोड्न सक्छु।"\nकेटा: "ओहो, त्यति धेरै माया!" 🥟❤️',
  'बुवा: "परीक्षामा कति आयो?"\nछोरो: "बुवा, सचिनको पनि कहिलेकाहीँ शून्य आउँछ नि!" 🏏',
  'डाक्टर: "तपाईं दिनमा कति घण्टा सुत्नुहुन्छ?"\nबिरामी: "२-३ घण्टा।"\nडाक्टर: "त्यो त धेरै कम भयो!"\nबिरामी: "रातमा ८ घण्टा छुट्टै हो डाक्टर साब" 😂',
  'नेपालीको तीन वटा मौसम: गर्मी, जाडो, र "दसैंमा घर कहिले जाने?" 🎉',
  'साथी: "तँ जिम किन जाँदैनस्?"\nम: "मेरो शरीर मन्दिर हो, र मन्दिरमा भिड गर्नु हुँदैन।" 🛕',
  'WiFi पासवर्ड सोध्दा पल्लाघरे दाइले भने: "पहिले भाडा तिर्नु, अनि पासवर्ड।"\nपासवर्ड रहेछ: "bhadatira123" 💀',
  'शिक्षक: "पानीको सूत्र के हो?"\nविद्यार्थी: "H I J K L M N O"\nशिक्षक: "यो के हो?"\nविद्यार्थी: "H to O भनेको सर!" 💧',
  'श्रीमतीले भनिन्: "तपाईंले मलाई बिहेअघि जस्तो माया गर्नुहुन्न।"\nश्रीमान्: "बिहेअघि त म अर्कैकी श्रीमतीलाई माया गर्थें नि!"\n(अहिले उहाँ अस्पतालमा हुनुहुन्छ 🏥)',
  'दाल भात तरकारी खाएपछि नेपाली: "आज हल्का खाने है।"\n१० मिनेटपछि: "अलिकति चाउचाउ बनाऊँ कि?" 🍜',
  'केटाले केटीलाई: "तिमी Google जस्तै छौ।"\nकेटी: "किन? स्मार्ट भएर?"\nकेटा: "होइन, जे सोध्यो त्यसको १० वटा उत्तर दिन्छौ!" 🔍',
  'Exam अघि: "यो पटक पहिलो दिनदेखि पढ्छु।"\nExam को अघिल्लो रात: "Syllabus कति रहेछ?" 📚',
  'नेपाली बस कन्डक्टर: "पछाडि खाली छ, खाली छ!"\nपछाडि: एउटा बाख्रा, तीन बोरा आलु र ४० जना मान्छे 🚌🐐',
  'बुवाको WhatsApp स्टाटस: "Good Morning 🌹" (बिहान ४:३० बजे)\nबुवाको WhatsApp स्टाटस: "Good Night 🌙" (साँझ ७ बजे) 👴',
  'साथी: "तेरो New Year resolution के हो?"\nम: "1920x1080" 🖥️',
  'आमाको तीन वटा टाइमर: "५ मिनेट", "अलि पछि", र "बुवालाई सोध्" ⏰',
  'Developer को प्रार्थना: "हे भगवान्, Friday मा deploy नगराइदिनुहोस्।"\nभगवान्: "Production मा test गर्ने तँ नै होस् नि!" 💻',
  'डाक्टर: "चिया कम पिउनुहोस्।"\nनेपाली: "ठीक छ, अब ठूलो कपमा एकचोटि मात्र पिउँछु" ☕',
];

export const MENTION_LINES = [
  'ओइ! आदर्श दाइको नाम लियौ? उहाँ अहिले मोमो खाँदै हुनुहुन्छ, डिस्टर्ब नगर 🥟😤',
  'आदर्श दाइ अहिले बिजी हुनुहुन्छ — सायद Kubernetes सँग झगडा गर्दै हुनुहुन्छ 🐳⚔️',
  'Aadarsha दाइ? उहाँ त legend हो legend! म उहाँको PA बोट, के सेवा गरूँ? 😎🤖',
  'आदर्श दाइको नाम लिएपछि एउटा जोक फ्री: WiFi बिनाको नेपाली = ब्याट्री बिनाको रिमोट 📺😂',
  'हल्ला नगर! आदर्श दाइ ध्यान गर्दै हुनुहुन्छ... मतलब सुत्दै हुनुहुन्छ 😴🧘',
  'आदर्श दाइ भन्नुहुन्छ: "म आउँदैछु" — नेपाली समयअनुसार, मतलब २ घण्टापछि ⏳😂',
  'दाइको नाम लिँदा पहिले चिया अफर गर्नुपर्छ, नियम हो नियम ☕🙏',
  'आदर्श दाइ अहिले offline, तर उहाँको स्वैग 24/7 online छ 🔥🕶️',
];

// Fallbacks for the away message when Gemini is unavailable. Statements, not jokes.
export const AWAY_LINES = [
  'दाइ अहिले chill मोडमा हुनुहुन्छ 😎 म उहाँको आत्मा हुँ, म्यासेज सुरक्षित राखेको छु, दाइ फर्किएपछि जवाफ आउँछ 👻',
  'Dada aile chill ma xa 🛋️ Ma dada ko aatma ho, message pugyo, dada le pachi reply garcha 👻✌️',
  'दाइको शरीर अहिले सोफामा छ, आत्मा म यहाँ ड्युटीमा छु 👻 तपाईंको म्यासेज दाइसम्म पुर्याउँछु!',
  'Dada aile offline mode ma tapasya gardai hunuhuncha 🧘 ma unko digital aatma, message note gariyo 📝',
  'दाइ अहिले आफ्नै संसारमा हराउनुभएको छ 🌌 म उहाँको आत्मा, तपाईंलाई भन्न आएँ: दाइ छिट्टै फर्किनुहुन्छ 👻',
  'Dada ko phone yahi cha, tara dada ko mann kahi aru cha 😌 ma dada ko aatma, reply pachi aaucha hai 👻',
];

export const DM_LINES = [
  'नमस्ते! 🙏 म आदर्श दाइको फंकी बोट हुँ। "!help" लेख, अनि रमाइलो सुरु गरौं 🎉',
  'ए हजुर! बोट हाजिर छ 🤖 जोक चाहियो भने "!joke", खेल खेल्ने भए "!help" 🎮',
  'हजुरको म्यासेज आयो, मेरो सर्किट नाच्न थाल्यो 💃🤖 "!help" लेखेर हेर न!',
];

const QUIZ = [
  { q: 'नेपालको राष्ट्रिय फूल कुन हो?', o: ['गुलाफ', 'लालीगुराँस', 'सयपत्री', 'कमल'], a: 1 },
  { q: 'नेपालको राष्ट्रिय पक्षी कुन हो?', o: ['मयूर', 'कालिज', 'डाँफे', 'सुगा'], a: 2 },
  { q: 'नेपालमा कति वटा प्रदेश छन्?', o: ['५', '६', '७', '८'], a: 2 },
  { q: 'नेपालमा कति वटा जिल्ला छन्?', o: ['७५', '७७', '७८', '७२'], a: 1 },
  { q: 'भगवान् बुद्ध कहाँ जन्मनुभएको हो?', o: ['काठमाडौं', 'जनकपुर', 'लुम्बिनी', 'गोरखा'], a: 2 },
  { q: 'नेपालको सबैभन्दा ठूलो ताल कुन हो?', o: ['फेवा', 'रारा', 'बेगनास', 'तिलिचो'], a: 1 },
  { q: 'नेपालको सबैभन्दा लामो नदी कुन हो?', o: ['कोशी', 'गण्डकी', 'कर्णाली', 'बागमती'], a: 2 },
  { q: 'सगरमाथा पहिलो पटक कुन सालमा चढियो?', o: ['१९४७', '१९५३', '१९६०', '१९५०'], a: 1 },
  { q: 'नेपालको सबैभन्दा होचो स्थान केचना कवल कुन जिल्लामा छ?', o: ['मोरङ', 'सुनसरी', 'झापा', 'सप्तरी'], a: 2 },
  { q: 'पोखरा कुन तालको किनारमा छ?', o: ['रारा', 'फेवा', 'फोक्सुण्डो', 'गोसाइँकुण्ड'], a: 1 },
  { q: 'नेपालको राष्ट्रिय खेल कुन हो?', o: ['फुटबल', 'क्रिकेट', 'भलिबल', 'कबड्डी'], a: 2 },
  { q: 'नेपालको राष्ट्रिय रङ कुन हो?', o: ['निलो', 'सिम्रिक', 'हरियो', 'सेतो'], a: 1 },
  { q: 'क्षेत्रफलको हिसाबले नेपालको सबैभन्दा ठूलो जिल्ला कुन हो?', o: ['हुम्ला', 'डोल्पा', 'मुगु', 'ताप्लेजुङ'], a: 1 },
  { q: 'नेपालमा ८००० मिटरभन्दा अग्ला कति हिमाल छन्?', o: ['५', '८', '१०', '१४'], a: 1 },
  { q: 'नेपालको राष्ट्रिय झण्डामा कति वटा त्रिकोण छन्?', o: ['१', '२', '३', '४'], a: 1 },
  { q: 'स्वयम्भूलाई विदेशीहरू के भन्छन्?', o: ['Monkey Temple', 'Golden Temple', 'Sky Temple', 'Lotus Temple'], a: 0 },
  { q: 'नेपालको संविधान २०७२ कुन महिनामा जारी भयो?', o: ['वैशाख', 'असोज', 'मंसिर', 'फागुन'], a: 1 },
];

const PAHELI = [
  { q: 'जति खन्यो उति ठूलो हुन्छ, म के हुँ?', a: ['खाल्डो', 'खाडल', 'khaldo', 'hole'] },
  { q: 'दाँत छ तर टोक्दैन, म के हुँ?', a: ['काइँयो', 'काइयो', 'kaiyo', 'comb', 'कंगी'] },
  { q: 'मुख छैन, पेट छैन, तर जे पनि खान्छ, म के हुँ?', a: ['आगो', 'aago', 'fire'] },
  { q: 'रातमा आउँछ, बिहान हराउँछ, आकाशमा चम्किन्छ, म के हुँ?', a: ['तारा', 'tara', 'star'] },
  { q: 'पानीबाट जन्मिन्छु, पानीमै मर्छु, म के हुँ?', a: ['नुन', 'noon', 'nun', 'salt'] },
  { q: 'जति अगाडि बढ्यो, उति पछाडि छोडिन्छ, म के हुँ?', a: ['पाइला', 'paila', 'footstep', 'पाउ'] },
  { q: 'मसँग सहर छ तर घर छैन, नदी छ तर पानी छैन, म के हुँ?', a: ['नक्सा', 'naksa', 'map'] },
  { q: 'सधैं आउँदैछु भन्छ, तर कहिल्यै आइपुग्दैन, म के हुँ?', a: ['भोलि', 'bholi', 'tomorrow'] },
  { q: 'जति सुकाउँछु उति भिज्छु, म के हुँ?', a: ['तौलिया', 'रुमाल', 'towel', 'taulia', 'rumal'] },
  { q: 'चार खुट्टा छन् तर एक पाइला पनि हिँड्दिनँ, म के हुँ?', a: ['टेबल', 'कुर्सी', 'खाट', 'table', 'chair', 'mech', 'मेच'] },
  { q: 'खुट्टा छैन तर हिँडिरहन्छु, मुख छैन तर समय बताउँछु, म के हुँ?', a: ['घडी', 'ghadi', 'clock', 'watch'] },
];

const RASHI_START = ['आज तपाईंको दिन', 'ग्रहहरू भन्छन् आज', 'शनि दाइ भन्नुहुन्छ आज', 'चन्द्रमा रिसाएर भन्छ आज'];
const RASHI_MID = [
  'मोमोको भाग्य अति उत्तम छ 🥟',
  'WiFi ले धोका दिन सक्छ 📶💔',
  'आमाले "एकछिन यता आइज" भन्ने सम्भावना ९९% छ 👩‍🍳',
  'क्रसले seen गरेर छोड्न सक्छ 👀',
  'बसमा सिट पाउने दुर्लभ योग छ 🚌✨',
  'साथीले "पैसा भोलि दिन्छु" भन्ने छ, नपत्याउनू 💸',
  'चिया तीन कप भन्दा बढी पिउने योग छ ☕☕☕',
  'boss ले "एउटा सानो काम" दिनेछ, जुन ठूलो हुनेछ 🧑‍💼',
];
const RASHI_END = ['शुभ अंक: ७ 🍀', 'शुभ रङ: मोमोको अचार रातो 🌶️', 'उपाय: दिउँसो एक निद्रा 😴', 'उपाय: आदर्श दाइलाई मिठाई खुवाउनु 🍬', 'शुभ दिशा: फ्रिजतिर 🧊'];

const ROASTS = [
  '{n} यति ढिलो reply गर्छ कि उसको message पुग्दा अर्को दसैं आइसक्छ 🐌',
  '{n} को फोटो देखेर camera ले पनि "retake" भन्यो 📸😂',
  '{n} लाई Google Maps ले पनि "तपाईं हराउनुभयो" भन्छ 🗺️',
  '{n} यति कन्जुस छ कि WiFi पनि अरूको चलाउँछ, password पनि अरूलाई सोधाउँछ 📶',
  '{n} को gym membership ले पनि उसलाई miss गर्छ 🏋️',
  '{n} ले "५ मिनेटमा आउँछु" भन्यो, घडीले resign गर्यो ⏰',
  '{n} बोल्न थाल्यो भने podcast पनि बोर हुन्छ 🎙️😴',
];

const HELP = `🤖 *आदर्शको फंकी बोट* 🤖

😂 *!joke* — नेपाली जोक
🎯 *!guess* — १ देखि १०० सम्मको नम्बर अनुमान गर
🧠 *!quiz* — नेपाल क्विज (A/B/C/D लेखेर उत्तर दे)
🧩 *!paheli* — पहेली (उत्तर सिधै लेख, *!uttar* ले उत्तर देखाउँछ)
✊ *!dkk dhunga|kagaj|kainchi* — ढुंगा-कागज-कैंची
🔮 *!rashifal* — आजको फनी राशिफल
🔥 *!roast नाम* — हल्का-फुल्का रोस्ट
🏆 *!score* — यो च्याटको लिडरबोर्ड
🛑 *!stop* — चलिरहेको खेल बन्द

ग्रुपमा "aadarshadhakalg" वा मलाई @mention गर्यो भने म बोल्छु 😎`;

const chats = new Map(); // chatId -> { game, scores: Map<name, points> }

function chat(chatId) {
  if (!chats.has(chatId)) chats.set(chatId, { game: null, scores: new Map() });
  return chats.get(chatId);
}

function addPoint(c, name) {
  c.scores.set(name, (c.scores.get(name) || 0) + 1);
}

const norm = (s) => s.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
const NEP_DIGITS = '०१२३४५६७८९';
const toAsciiDigits = (s) => s.replace(/[०-९]/g, (d) => String(NEP_DIGITS.indexOf(d)));

export function hasActiveGame(chatId) {
  return Boolean(chats.get(chatId)?.game);
}

export const randomJoke = () => pick(JOKES);
export const randomMentionLine = () => pick(MENTION_LINES);
export const randomDmLine = () => pick(DM_LINES);
export const randomAwayLine = () => pick(AWAY_LINES);

function rashifal(name) {
  return `🔮 *${name}* को आजको राशिफल:\n${pick(RASHI_START)} ${pick(RASHI_MID)}\n${pick(RASHI_END)}`;
}

function dkk(arg, name, c) {
  const moves = { dhunga: '✊ ढुंगा', kagaj: '✋ कागज', kainchi: '✌️ कैंची' };
  const alias = { ढुंगा: 'dhunga', rock: 'dhunga', कागज: 'kagaj', paper: 'kagaj', कैंची: 'kainchi', scissors: 'kainchi', kaichi: 'kainchi' };
  const you = moves[arg] ? arg : alias[arg];
  if (!you) return 'के फ्याँक्ने हो? *!dkk dhunga*, *!dkk kagaj* वा *!dkk kainchi* लेख 🤔';
  const me = pick(Object.keys(moves));
  const beats = { dhunga: 'kainchi', kagaj: 'dhunga', kainchi: 'kagaj' };
  const line = `तिमी: ${moves[you]}  |  म: ${moves[me]}\n`;
  if (you === me) return line + 'बराबरी! फेरि खेल्ने? 🤝';
  if (beats[you] === me) {
    addPoint(c, name);
    return line + `${name} जित्यो! 🎉 (+१ अंक)`;
  }
  return line + 'हाहा, बोटले जित्यो! 🤖😎';
}

// Returns a reply string, or null when the message isn't a command or game move.
export function handleGame(chatId, text, name) {
  const c = chat(chatId);
  const t = text.trim();
  const lower = t.toLowerCase();

  if (lower.startsWith('!')) {
    const [cmd, ...rest] = lower.slice(1).split(/\s+/);
    const arg = rest.join(' ');
    switch (cmd) {
      case 'help': case 'menu': case 'start':
        return HELP;
      case 'joke': case 'jokes': case 'jok':
        return `😂 ${randomJoke()}`;
      case 'rashifal': case 'horoscope':
        return rashifal(name);
      case 'roast': {
        const target = t.slice(1).split(/\s+/).slice(1).join(' ').replace(/^@/, '') || name;
        return `🔥 ${pick(ROASTS).replaceAll('{n}', target)}\n(मजाक मात्र हो है 😜)`;
      }
      case 'dkk': case 'rps':
        return dkk(arg, name, c);
      case 'guess':
        c.game = { type: 'guess', n: 1 + Math.floor(Math.random() * 100), tries: 0 };
        return '🎯 मैले १ देखि १०० बीचको एउटा नम्बर सोचेँ। अनुमान गर! (नम्बर मात्र लेख)';
      case 'quiz': {
        const q = pick(QUIZ);
        c.game = { type: 'quiz', ...q };
        const opts = q.o.map((o, i) => `${'ABCD'[i]}) ${o}`).join('\n');
        return `🧠 *क्विज टाइम!*\n${q.q}\n\n${opts}\n\nA/B/C/D लेख!`;
      }
      case 'paheli': case 'riddle': {
        const p = pick(PAHELI);
        c.game = { type: 'paheli', ...p };
        return `🧩 *पहेली:* ${p.q}\n(उत्तर लेख, हार खायौ भने *!uttar*)`;
      }
      case 'uttar': case 'answer':
        if (c.game?.type === 'paheli') {
          const a = c.game.a[0];
          c.game = null;
          return `उत्तर थियो: *${a}* 😏 फेरि खेल्ने? *!paheli*`;
        }
        if (c.game?.type === 'quiz') {
          const a = c.game.o[c.game.a];
          c.game = null;
          return `सही उत्तर: *${a}* 📚`;
        }
        return 'अहिले कुनै पहेली/क्विज चलिरहेको छैन 🤷';
      case 'stop': case 'skip':
        if (!c.game) return 'कुनै खेल चलिरहेको छैन 🤷';
        c.game = null;
        return 'खेल बन्द गरियो 🛑';
      case 'score': case 'scores': case 'leaderboard': {
        if (!c.scores.size) return 'अहिलेसम्म कसैले अंक पाएको छैन। *!quiz* खेल न! 🏆';
        const rows = [...c.scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
        const medals = ['🥇', '🥈', '🥉'];
        return '🏆 *लिडरबोर्ड*\n' + rows.map(([n, p], i) => `${medals[i] || '▫️'} ${n}: ${p}`).join('\n');
      }
      default:
        return null;
    }
  }

  const g = c.game;
  if (!g) return null;

  if (g.type === 'guess') {
    const m = toAsciiDigits(t).match(/^\d{1,3}$/);
    if (!m) return null;
    const n = Number(m[0]);
    g.tries++;
    if (n === g.n) {
      c.game = null;
      addPoint(c, name);
      return `🎉 वाह ${name}! ${g.n} नै हो! ${g.tries} पटकमा भेट्टायौ (+१ अंक) 🏆`;
    }
    return n < g.n ? `${n}? अलि माथि जाऊ ⬆️` : `${n}? अलि तल झर ⬇️`;
  }

  if (g.type === 'quiz') {
    const m = lower.match(/^([abcd1-4])$/);
    if (!m) return null;
    const idx = 'abcd'.includes(m[1]) ? 'abcd'.indexOf(m[1]) : Number(m[1]) - 1;
    if (idx === g.a) {
      c.game = null;
      addPoint(c, name);
      return `✅ सही! ${name} लाई +१ अंक 🎉 उत्तर: *${g.o[g.a]}*\nअर्को? *!quiz*`;
    }
    return `❌ गलत ${name}! अरू कसैले कोसिस गर 😜`;
  }

  if (g.type === 'paheli') {
    const guess = norm(t);
    if (!guess || guess.length > 30) return null;
    if (g.a.some((a) => guess.includes(norm(a)))) {
      c.game = null;
      addPoint(c, name);
      return `🎉 एकदम सही ${name}! उत्तर *${g.a[0]}* (+१ अंक) 🧠`;
    }
    return null; // wrong guesses stay quiet so normal chat isn't spammed
  }
  return null;
}
