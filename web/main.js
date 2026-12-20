// 上架后把 Google Play 的地址填在这里：主按钮会变成“在 Google Play 获取”，内测提示会隐藏
const STORE_URL = '';

const $$ = (s) => [...document.querySelectorAll(s)];
const LANGS = { zh: 'zh-CN', en: 'en', ja: 'ja' };
if (STORE_URL) {
  for (const a of $$('[data-store]')) { a.href = STORE_URL; a.dataset.i18n = 'hero.store'; a.textContent = '在 Google Play 获取'; }
  for (const p of $$('[data-status]')) p.hidden = true;
}

// 每个要翻译的位置：读写文字、属性
const slots = [
  ...$$('[data-i18n]').map((e) => (e.tagName === 'META' ? [e.dataset.i18n, e, 'content'] : [e.dataset.i18n, e, null])),
  ...$$('[data-i18n-alt]').map((e) => [e.dataset.i18nAlt, e, 'alt']),
  ...$$('[data-i18n-label]').map((e) => [e.dataset.i18nLabel, e, 'aria-label']),
];
const zh = Object.fromEntries(slots.map(([k, e, attr]) => [k, attr ? e.getAttribute(attr) : e.textContent]));
const dict = { zh, ...window.I18N };

function setLang(lang) {
  for (const [k, e, attr] of slots) {
    const text = dict[lang][k];
    if (text === undefined) { console.error(`i18n：${lang} 缺少 ${k}`); continue; }
    if (attr) e.setAttribute(attr, text); else e.textContent = text;
  }
  document.documentElement.lang = LANGS[lang];
  for (const b of $$('[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
}
// 先看网址 ?lang=，再看上次的选择，最后看浏览器的语言；都不是这三种时用英文
function initialLang() {
  let saved = null;
  try { saved = localStorage.getItem('lang'); } catch { /* 浏览器禁止了存储 */ }
  const wanted = [new URLSearchParams(location.search).get('lang'), saved, ...(navigator.languages ?? [])];
  return wanted.map((l) => l?.slice(0, 2).toLowerCase()).find((l) => Object.hasOwn(LANGS, l ?? '')) ?? 'en';
}
setLang(initialLang());
for (const b of $$('[data-lang]')) b.addEventListener('click', () => {
  setLang(b.dataset.lang);
  try { localStorage.setItem('lang', b.dataset.lang); } catch { /* 同上 */ }
  const u = new URL(location.href); u.searchParams.set('lang', b.dataset.lang); history.replaceState(null, '', u);
});

// 顶栏：在首屏画面上透明，滚过以后变成白底
const top_ = document.getElementById('top'), burger = document.querySelector('.burger');
new IntersectionObserver(([e]) => { for (const [el, c] of [[top_, 'solid'], [document.documentElement, 'past']]) el.classList.toggle(c, !e.isIntersecting); }, { rootMargin: '-72px 0px 0px' }).observe(document.getElementById('hero'));
const openMenu = (on) => { top_.classList.toggle('open', on); burger.setAttribute('aria-expanded', String(on)); };
burger.addEventListener('click', () => openMenu(!top_.classList.contains('open')));
document.getElementById('menu').addEventListener('click', (e) => { if (e.target.closest('a')) openMenu(false); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && top_.classList.contains('open')) { openMenu(false); burger.focus(); } });
