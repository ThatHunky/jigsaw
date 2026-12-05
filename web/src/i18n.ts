// UI strings in English and Ukrainian. Keys are what the text is for.

export type Lang = 'en' | 'uk';

const en = {
  title: 'Jigsaw',
  'menu.start': 'Drag the last piece into the gap to start.',
  'menu.startNow': 'Start now',
  'menu.resume': 'Resume {placed} of {total}',
  'menu.pieces': 'Pieces',
  'menu.locked': 'Finish {np} to unlock',
  'menu.newPicture': 'New picture',
  'menu.myPhoto': 'Use my photo',
  'menu.sound': 'Sound',
  'menu.haptics': 'Vibration',
  'menu.language': 'Українська',
  'menu.languageShort': 'Укр',
  'hud.menu': 'Menu',
  'tip.drag': 'Drag pieces onto the board. They click in when they get close.',
  'tip.combo': 'Place the next piece within 3 seconds to start a combo.',
  'tip.comboGot': 'Combo! Keep going before the ring runs out.',
  'tip.zoomTouch': 'Pinch to zoom. Drag the table to look around.',
  'tip.zoomMouse': 'Scroll to zoom. Drag the table to look around.',
  'tip.edges': 'Tip: pieces with a flat side belong on the border.',
  'banner.border': 'Border done',
  'banner.photoFailed': 'That image could not be opened. Try a JPEG or PNG.',
  'banner.copied': 'Copied',
  'done.title': 'Solved in {time}',
  'done.summary': '{np}. Best combo ×{combo}.',
  'done.best': 'New personal best.',
  'done.unlocked': 'Unlocked: {np}.',
  'done.next': 'Next: {np}',
  'done.again': 'Play again',
  'done.share': 'Share',
  'done.shareText': 'Solved a {n}-piece jigsaw in {time} with a ×{combo} combo.',
  'praise.3': 'Nice',
  'praise.5': 'Great',
  'praise.7': 'On fire',
  'praise.10': 'Unstoppable',
  'praise.15': 'Legendary',
  'err.webgl': 'This puzzle needs WebGL2, and this browser does not provide it. Try a recent Chrome, Safari or Firefox.',
};

const uk: Record<keyof typeof en, string> = {
  title: 'Пазл',
  'menu.start': 'Перетягніть останній шматок на місце, щоб почати.',
  'menu.startNow': 'Почати зараз',
  'menu.resume': 'Продовжити: {placed} з {total}',
  'menu.pieces': 'Шматки',
  'menu.locked': 'Зберіть пазл на {np}, щоб відкрити',
  'menu.newPicture': 'Інша картинка',
  'menu.myPhoto': 'Моє фото',
  'menu.sound': 'Звук',
  'menu.haptics': 'Вібрація',
  'menu.language': 'English',
  'menu.languageShort': 'Eng',
  'hud.menu': 'Меню',
  'tip.drag': 'Перетягуйте шматки на поле. Біля потрібного місця шматок сам клацне й стане.',
  'tip.combo': 'Поставте наступний шматок протягом 3 секунд, щоб почати комбо.',
  'tip.comboGot': 'Комбо! Продовжуйте, поки коло не згасло.',
  'tip.zoomTouch': 'Зведіть пальці, щоб наблизити. Тягніть стіл, щоб роздивитися.',
  'tip.zoomMouse': 'Коліщатко наближає. Тягніть стіл, щоб роздивитися.',
  'tip.edges': 'Порада: шматки з рівним краєм — це рамка.',
  'banner.border': 'Рамку зібрано',
  'banner.photoFailed': 'Не вдалося відкрити зображення. Спробуйте JPEG або PNG.',
  'banner.copied': 'Скопійовано',
  'done.title': 'Зібрано за {time}',
  'done.summary': '{np}. Найкраще комбо ×{combo}.',
  'done.best': 'Новий особистий рекорд.',
  'done.unlocked': 'Відкрито: {np}.',
  'done.next': 'Далі: {np}',
  'done.again': 'Ще раз',
  'done.share': 'Поділитися',
  'done.shareText': 'Пазл на {np} зібрано за {time}, комбо ×{combo}.',
  'praise.3': 'Гарно',
  'praise.5': 'Чудово',
  'praise.7': 'Вогонь',
  'praise.10': 'Нестримно',
  'praise.15': 'Легендарно',
  'err.webgl': 'Для пазла потрібен WebGL2, а цей браузер його не підтримує. Спробуйте свіжий Chrome, Safari чи Firefox.',
};

export type Key = keyof typeof en;
const dicts: Record<Lang, Record<Key, string>> = { en, uk };

let lang: Lang = 'en';

export function detectLang(saved?: string): Lang {
  if (saved === 'en' || saved === 'uk') return saved;
  return navigator.languages.some((l) => l.toLowerCase().startsWith('uk')) ? 'uk' : 'en';
}

export function setLang(l: Lang) {
  lang = l;
  document.documentElement.lang = l;
  document.title = t('title');
  document.querySelectorAll<HTMLElement>('[data-t]').forEach((el) => {
    el.textContent = t(el.dataset.t as Key);
  });
  document.querySelectorAll<HTMLElement>('[data-t-label]').forEach((el) => {
    el.setAttribute('aria-label', t(el.dataset.tLabel as Key));
  });
}

export function getLang() {
  return lang;
}

/** "24 pieces" / "24 шматки", with Ukrainian number agreement. */
export function pieces(n: number) {
  if (lang === 'en') return `${n} ${n === 1 ? 'piece' : 'pieces'}`;
  const d = n % 10, h = n % 100;
  const word = d === 1 && h !== 11 ? 'шматок' : d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'шматки' : 'шматків';
  return `${n} ${word}`;
}

export function t(key: Key, vars: Record<string, string | number> = {}) {
  const v: Record<string, string | number> = { ...vars };
  if (typeof v.n === 'number' && v.np === undefined) v.np = pieces(v.n);
  return dicts[lang][key].replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));
}
