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
  'menu.daily': 'Daily puzzle #{num}',
  'menu.dailySub': '{np}. A new one every day.',
  'menu.dailyContinue': 'Continue: {placed} of {total}',
  'menu.dailyDone': 'Solved today in {time}',
  'menu.dailyAgain': 'New one tomorrow. Tap to replay.',
  'menu.streak': 'Streak: {nd}',
  'done.daily': 'Daily puzzle #{num}. {np}. Best combo ×{combo}.',
  'done.streak': 'Streak: {nd}. Next puzzle tomorrow.',
  'done.menu': 'Menu',
  'done.dailyShareText': 'Daily jigsaw #{num} solved in {time}. Combo ×{combo}. Streak: {nd}.',
  'share.stats': '{np}. Combo ×{combo}.',
  'banner.imageCopied': 'Picture and text copied',
  'sync.prompt': 'Keep your progress on every device.',
  'sync.login': 'Log in with Telegram',
  'sync.as': 'Synced as {name}.',
  'sync.logout': 'Log out',
  'sync.confirmLogout': 'Log out on this device? Your progress stays here.',
  'sync.ok': 'Logged in. Progress now syncs.',
  'sync.failed': 'Telegram login did not finish. Try again.',
  'pool.offer': 'Add this photo to the public pool',
  'pool.title': 'Share your photo',
  'pool.about': 'Once the site owner approves it in Telegram, other players can puzzle it too. Location and camera data are removed before anything is stored.',
  'pool.nickname': 'Name to show (optional)',
  'pool.consent': 'I took this photo or own the rights to it, it shows no identifiable people without their consent, and I grant the site a licence to use it.',
  'pool.send': 'Send for review',
  'pool.cancel': 'Cancel',
  'pool.sent': 'Sent. It appears once approved.',
  'pool.duplicate': 'This photo is already in the pool or waiting for review.',
  'pool.tooSmall': 'This photo is too small for the pool.',
  'pool.limited': 'Too many photos sent. Try again later.',
  'pool.failed': 'Could not send the photo. Try again later.',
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
  'menu.daily': 'Пазл дня #{num}',
  'menu.dailySub': '{np}. Щодня новий.',
  'menu.dailyContinue': 'Продовжити: {placed} з {total}',
  'menu.dailyDone': 'Сьогодні зібрано за {time}',
  'menu.dailyAgain': 'Новий буде завтра. Натисніть, щоб зіграти ще.',
  'menu.streak': 'Серія: {nd}',
  'done.daily': 'Пазл дня #{num}. {np}. Найкраще комбо ×{combo}.',
  'done.streak': 'Серія: {nd}. Наступний пазл завтра.',
  'done.menu': 'Меню',
  'done.dailyShareText': 'Пазл дня #{num} зібрано за {time}. Комбо ×{combo}. Серія: {nd}.',
  'share.stats': '{np}. Комбо ×{combo}.',
  'banner.imageCopied': 'Картинку й текст скопійовано',
  'sync.prompt': 'Зберігайте прогрес на всіх пристроях.',
  'sync.login': 'Увійти через Telegram',
  'sync.as': 'Синхронізовано: {name}.',
  'sync.logout': 'Вийти',
  'sync.confirmLogout': 'Вийти на цьому пристрої? Прогрес залишиться тут.',
  'sync.ok': 'Ви увійшли. Прогрес синхронізується.',
  'sync.failed': 'Вхід через Telegram не завершився. Спробуйте ще раз.',
  'pool.offer': 'Додати це фото до спільної добірки',
  'pool.title': 'Поділитися фото',
  'pool.about': 'Коли власник сайту схвалить його в Telegram, інші гравці теж зможуть його складати. Дані про місце й камеру видаляються ще до збереження.',
  'pool.nickname': 'Підпис (необов’язково)',
  'pool.consent': 'Це фото моє або я маю на нього права, на ньому немає впізнаваних людей без їхньої згоди, і я дозволяю сайту його використовувати.',
  'pool.send': 'Надіслати на перевірку',
  'pool.cancel': 'Скасувати',
  'pool.sent': 'Надіслано. Фото з’явиться після схвалення.',
  'pool.duplicate': 'Це фото вже є в добірці або чекає на перевірку.',
  'pool.tooSmall': 'Фото замале для добірки.',
  'pool.limited': 'Забагато надсилань. Спробуйте пізніше.',
  'pool.failed': 'Не вдалося надіслати фото. Спробуйте пізніше.',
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

/** Ukrainian number agreement: [1, 2-4, 5+] forms. */
function ukForm(n: number, forms: [string, string, string]) {
  const d = n % 10, h = n % 100;
  return d === 1 && h !== 11 ? forms[0] : d >= 2 && d <= 4 && (h < 12 || h > 14) ? forms[1] : forms[2];
}

/** "24 pieces" / "24 шматки". */
export function pieces(n: number) {
  if (lang === 'en') return `${n} ${n === 1 ? 'piece' : 'pieces'}`;
  return `${n} ${ukForm(n, ['шматок', 'шматки', 'шматків'])}`;
}

/** "3 days" / "3 дні". */
export function days(n: number) {
  if (lang === 'en') return `${n} ${n === 1 ? 'day' : 'days'}`;
  return `${n} ${ukForm(n, ['день', 'дні', 'днів'])}`;
}

export function t(key: Key, vars: Record<string, string | number> = {}) {
  const v: Record<string, string | number> = { ...vars };
  if (typeof v.n === 'number' && v.np === undefined) v.np = pieces(v.n);
  if (typeof v.d === 'number' && v.nd === undefined) v.nd = days(v.d);
  return dicts[lang][key].replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));
}
