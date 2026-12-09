import { LANGUAGES, MAX_LANGUAGES } from './config.js?v=0.7.0';

const $ = id => document.getElementById(id);
const dialog = $('langDialog');
const form = $('langForm');
const list = $('langList');

/** Short label for the header button, e.g. "DE · EN". */
export const languageLabel = codes =>
  codes.map(c => (LANGUAGES.find(l => l.code === c)?.bcp || c).toUpperCase()).join(' · ');

/**
 * @param {{get: () => string[], onChange: (codes: string[]) => void}} opts
 */
export function initLangDialog({ get, onChange }) {
  for (const lang of LANGUAGES) {
    const label = document.createElement('label');
    label.className = 'lang';
    const input = Object.assign(document.createElement('input'), { type: 'checkbox', value: lang.code });
    const name = document.createElement('span');
    name.textContent = lang.name;
    label.append(input, name);
    list.append(label);
  }
  const boxes = () => [...list.querySelectorAll('input')];
  const limit = () => {
    const n = boxes().filter(b => b.checked).length;
    for (const b of boxes()) b.disabled = !b.checked && n >= MAX_LANGUAGES;
  };
  list.addEventListener('change', limit);

  $('langBtn').addEventListener('click', () => {
    const current = get();
    for (const b of boxes()) b.checked = current.includes(b.value);
    limit();
    dialog.showModal();
  });
  $('langClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  form.addEventListener('submit', e => {
    e.preventDefault();
    const codes = boxes().filter(b => b.checked).map(b => b.value);
    dialog.close();
    onChange(codes.length ? codes : ['eng']);
  });
}
