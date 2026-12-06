// The 27 first-level units of Ukraine (ISO 3166-2:UA): 24 oblasts, the Autonomous Republic
// of Crimea and the cities of Kyiv and Sevastopol. Ukraine's internationally recognised borders.
//
// Used by the server (geo DB names -> ISO codes, region names in /stats) and by
// scripts/build-ua-map.mjs (names in web/public/ua-regions.json). Keep both in mind when editing.

/** code -> { en, uk, aliases } (aliases are matched after normaliseName()). */
export const UA_REGIONS = {
  'UA-05': { en: 'Vinnytsia Oblast', uk: 'Вінницька область', aliases: ['vinnytsia', 'vinnytsya', 'vinnitsa', 'vinnitsya', 'vinnytska', 'vinnitskaya'] },
  'UA-07': { en: 'Volyn Oblast', uk: 'Волинська область', aliases: ['volyn', 'volhynia', 'volynska', 'volynskaya'] },
  'UA-09': { en: 'Luhansk Oblast', uk: 'Луганська область', aliases: ['luhansk', 'luhanska', 'lugansk', 'luganskaya'] },
  'UA-12': { en: 'Dnipropetrovsk Oblast', uk: 'Дніпропетровська область', aliases: ['dnipropetrovsk', 'dnipropetrovska', 'dnepropetrovsk', 'dnepropetrovskaya', 'dnipro'] },
  'UA-14': { en: 'Donetsk Oblast', uk: 'Донецька область', aliases: ['donetsk', 'donetska', 'donetskaya'] },
  'UA-18': { en: 'Zhytomyr Oblast', uk: 'Житомирська область', aliases: ['zhytomyr', 'zhytomyrska', 'zhitomir', 'zhitomirskaya'] },
  'UA-21': { en: 'Zakarpattia Oblast', uk: 'Закарпатська область', aliases: ['zakarpattia', 'zakarpattya', 'zakarpatska', 'zakarpatskaya', 'transcarpathia', 'transcarpathian'] },
  'UA-23': { en: 'Zaporizhzhia Oblast', uk: 'Запорізька область', aliases: ['zaporizhzhia', 'zaporizhzhya', 'zaporizhia', 'zaporizhya', 'zaporizka', 'zaporozhye', 'zaporozhskaya'] },
  'UA-26': { en: 'Ivano-Frankivsk Oblast', uk: 'Івано-Франківська область', aliases: ['ivano-frankivsk', 'ivano-frankivska', 'ivano-frankovsk', 'ivano-frankovskaya'] },
  'UA-30': { en: 'Kyiv', uk: 'Київ', aliases: ['kyiv city', 'kiev city', 'city of kyiv', 'city of kiev', 'kyiv misto', 'misto kyiv'] },
  'UA-32': { en: 'Kyiv Oblast', uk: 'Київська область', aliases: ['kyiv', 'kiev', 'kyivska', 'kievskaya'] },
  'UA-35': { en: 'Kirovohrad Oblast', uk: 'Кіровоградська область', aliases: ['kirovohrad', 'kirovohradska', 'kirovograd', 'kirovogradskaya', 'kropyvnytskyi'] },
  'UA-40': { en: 'Sevastopol', uk: 'Севастополь', aliases: ['sevastopol', 'sebastopol', 'sevastopol city', 'sebastopol city', 'city of sevastopol'] },
  'UA-43': { en: 'Autonomous Republic of Crimea', uk: 'Автономна Республіка Крим', aliases: ['crimea', 'republic of crimea', 'autonomous republic of crimea', 'krym', 'avtonomna respublika krym', 'krim'] },
  'UA-46': { en: 'Lviv Oblast', uk: 'Львівська область', aliases: ['lviv', 'lvivska', 'lvov', 'lvovskaya'] },
  'UA-48': { en: 'Mykolaiv Oblast', uk: 'Миколаївська область', aliases: ['mykolaiv', 'mykolayiv', 'mykolaivska', 'nikolaev', 'nikolayev', 'nikolaevskaya'] },
  'UA-51': { en: 'Odesa Oblast', uk: 'Одеська область', aliases: ['odesa', 'odessa', 'odeska', 'odesskaya'] },
  'UA-53': { en: 'Poltava Oblast', uk: 'Полтавська область', aliases: ['poltava', 'poltavska', 'poltavskaya'] },
  'UA-56': { en: 'Rivne Oblast', uk: 'Рівненська область', aliases: ['rivne', 'rivnenska', 'rovno', 'rovenskaya'] },
  'UA-59': { en: 'Sumy Oblast', uk: 'Сумська область', aliases: ['sumy', 'sumska', 'sumskaya'] },
  'UA-61': { en: 'Ternopil Oblast', uk: 'Тернопільська область', aliases: ['ternopil', 'ternopilska', 'ternopol', 'ternopolskaya'] },
  'UA-63': { en: 'Kharkiv Oblast', uk: 'Харківська область', aliases: ['kharkiv', 'kharkivska', 'kharkov', 'kharkovskaya'] },
  'UA-65': { en: 'Kherson Oblast', uk: 'Херсонська область', aliases: ['kherson', 'khersonska', 'khersonskaya'] },
  'UA-68': { en: 'Khmelnytskyi Oblast', uk: 'Хмельницька область', aliases: ['khmelnytskyi', 'khmelnytskyy', 'khmelnytsky', 'khmelnytskiy', 'khmelnytska', 'khmelnitskiy', 'khmelnitskaya'] },
  'UA-71': { en: 'Cherkasy Oblast', uk: 'Черкаська область', aliases: ['cherkasy', 'cherkaska', 'cherkassy', 'cherkasskaya'] },
  'UA-74': { en: 'Chernihiv Oblast', uk: 'Чернігівська область', aliases: ['chernihiv', 'chernihivska', 'chernigov', 'chernigovskaya'] },
  'UA-77': { en: 'Chernivtsi Oblast', uk: 'Чернівецька область', aliases: ['chernivtsi', 'chernivetska', 'chernovtsy', 'chernovitskaya'] },
};

export const UA_REGION_CODES = Object.keys(UA_REGIONS);

/** Short label for chat summaries: "Lviv", "Kyiv", "Kyiv Obl.", "Crimea". */
export function shortRegionName(code) {
  if (code === 'UA-32') return 'Kyiv Obl.';
  if (code === 'UA-43') return 'Crimea';
  return UA_REGIONS[code]?.en.replace(/ Oblast$/, '') ?? code;
}

/**
 * Lower-cases, drops apostrophes (', ’, ʼ, `) and the words oblast/region/province/obl.
 * "Kharkivs’ka Oblast’" -> "kharkivska" (the aliases list such adjective forms).
 */
export function normaliseName(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’ʼ`´‘]/g, '')
    .replace(/\b(oblast|oblasti|region|province|obl\.?)(?=\s|$)/g, ' ')
    .replace(/[\s_]+/g, ' ')
    .trim();
}

const BY_ALIAS = new Map();
for (const [code, r] of Object.entries(UA_REGIONS)) {
  // Not r.en itself: "Kyiv" (UA-30's name) means the oblast in the geo DB.
  for (const a of r.aliases) {
    const k = normaliseName(a);
    if (BY_ALIAS.has(k) && BY_ALIAS.get(k) !== code) throw new Error(`ua-regions: alias ${k} used twice`);
    BY_ALIAS.set(k, code);
  }
}

/** A Ukrainian first-level unit name in any common English spelling -> ISO code, or null. */
export function regionCodeFromName(name) {
  const k = normaliseName(name);
  return (k && BY_ALIAS.get(k)) || null;
}

// City names: the geo DB adds district suffixes ("Kyiv (Pechers'kyi district)") and mixes
// spellings. Fold the big ones so "top cities" does not fragment.
const CITY_ALIASES = {
  kiev: 'Kyiv', kyiv: 'Kyiv',
  odessa: 'Odesa', odesa: 'Odesa',
  kharkov: 'Kharkiv', kharkiv: 'Kharkiv',
  lvov: 'Lviv', lviv: 'Lviv',
  dnepr: 'Dnipro', dnipro: 'Dnipro', dnepropetrovsk: 'Dnipro', dnipropetrovsk: 'Dnipro',
  zaporizhzhia: 'Zaporizhzhia', zaporizhzhya: 'Zaporizhzhia', zaporizhia: 'Zaporizhzhia', zaporozhye: 'Zaporizhzhia',
  mykolaiv: 'Mykolaiv', mykolayiv: 'Mykolaiv', nikolaev: 'Mykolaiv',
  sebastopol: 'Sevastopol', sevastopol: 'Sevastopol',
  vinnitsa: 'Vinnytsia', vinnytsya: 'Vinnytsia', vinnytsia: 'Vinnytsia',
  khmelnytskyy: 'Khmelnytskyi', khmelnytskyi: 'Khmelnytskyi', khmelnitskiy: 'Khmelnytskyi',
  'kryvyi rih': 'Kryvyi Rih', 'krivoy rog': 'Kryvyi Rih',
  'ivano-frankovsk': 'Ivano-Frankivsk',
  rovno: 'Rivne', chernigov: 'Chernihiv', chernovtsy: 'Chernivtsi', zhitomir: 'Zhytomyr',
  kirovograd: 'Kropyvnytskyi', kropyvnytskyi: 'Kropyvnytskyi',
  simferopol: 'Simferopol',
};

/** "Kyiv (Shevchenkivs'kyi district)" -> "Kyiv"; "Odessa" -> "Odesa". Null for empty or odd input. */
export function normaliseCity(name) {
  if (typeof name !== 'string') return null;
  const base = name.normalize('NFC').replace(/\s*\(.*$/, '').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  if (!base || base.length > 48) return null;
  return CITY_ALIASES[normaliseName(base)] ?? base;
}
