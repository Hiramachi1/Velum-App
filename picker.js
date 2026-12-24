// Seletor de telas e janelas. Atualiza as miniaturas a cada 3s para que uma
// janela aberta depois apareça sem fechar o seletor.
const grid = document.getElementById('grid');
const go = document.getElementById('go');
let kind = 'window';
let chosen = null;
let list = [];
let first = true;
const sound = document.getElementById('sound');
const appsBox = document.getElementById('apps');

// Apps tirados do som da tela inteira, lembrados pelo executável (o pid muda
// a cada vez que o app abre). Quem não está na lista entra.
const MUTED_KEY = 'velum:muted-apps';
let muted = new Set();
try { muted = new Set(JSON.parse(localStorage.getItem(MUTED_KEY) || '[]')); } catch { /* lista nova */ }
let apps = [];

const mutedPids = () => apps.filter((a) => muted.has(a.key)).map((a) => a.pid);
const choose = (id) => {
  const isScreen = list.find((s) => s.id === id)?.kind === 'screen';
  window.picker.choose(id, sound.checked, isScreen && sound.checked ? mutedPids() : []);
};

function el(tag, props = {}, kids = []) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

const NOTES = {
  screen: 'O som do computador, menos o do próprio Velum.',
  window: 'Só o som deste aplicativo.',
};

function renderApps() {
  appsBox.hidden = !(kind === 'screen' && sound.checked && apps.length);
  if (appsBox.hidden) return;
  appsBox.replaceChildren(el('span', { className: 'note', textContent: 'Som de:' }));
  for (const a of apps) {
    const on = !muted.has(a.key);
    const chip = el('button', {
      type: 'button',
      className: 'app',
      title: on ? `${a.name}: entra no som (clique para tirar)` : `${a.name}: fora do som (clique para incluir)`,
    }, [...(a.icon ? [el('img', { src: a.icon, alt: '' })] : []), el('span', { textContent: a.name })]);
    chip.setAttribute('aria-pressed', String(on));
    chip.onclick = () => {
      if (on) muted.add(a.key);
      else muted.delete(a.key);
      localStorage.setItem(MUTED_KEY, JSON.stringify([...muted]));
      renderApps();
    };
    appsBox.append(chip);
  }
}

function render() {
  document.getElementById('note').textContent = NOTES[kind];
  renderApps();
  // O jogo aberto primeiro; o resto na ordem do Windows.
  const items = list.filter((s) => s.kind === kind).sort((a, b) => b.game - a.game);
  grid.replaceChildren();
  if (!items.length) {
    grid.append(el('p', { className: 'empty', textContent: 'Nada para mostrar aqui.' }));
    return;
  }
  for (const s of items) {
    const thumb = el('div', { className: 'thumb' }, s.thumb ? [el('img', { src: s.thumb, alt: '' })] : []);
    const name = el('div', { className: 'name' }, [
      ...(s.icon ? [el('img', { src: s.icon, alt: '' })] : []),
      el('span', { textContent: s.name }),
      ...(s.game ? [el('b', { className: 'tag', textContent: 'Jogo' })] : []),
    ]);
    const card = el('button', { className: `src${s.id === chosen ? ' on' : ''}`, title: s.name }, [thumb, name]);
    card.onclick = () => { chosen = s.id; go.disabled = false; render(); };
    card.ondblclick = () => choose(s.id);
    grid.append(card);
  }
}

async function refresh() {
  // A lista de apps com som também muda: quem abriu um vídeo agora aparece.
  [list, apps] = await Promise.all([
    window.picker.sources(),
    window.picker.apps ? window.picker.apps().catch(() => []) : [],
  ]);
  if (chosen && !list.some((s) => s.id === chosen)) { chosen = null; go.disabled = true; }
  // Com um jogo aberto, quase sempre é ele. Só na abertura: depois a escolha é
  // de quem está olhando.
  const game = first && list.find((s) => s.game);
  if (game && !chosen) { chosen = game.id; go.disabled = false; }
  first = false;
  render();
}

for (const b of document.querySelectorAll('.tabs button')) {
  b.onclick = () => {
    kind = b.dataset.kind;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    render();
  };
}
sound.addEventListener('change', renderApps);
go.onclick = () => chosen && choose(chosen);
document.getElementById('cancel').onclick = () => window.picker.choose(null);
document.getElementById('close').onclick = () => window.picker.choose(null);
// Clicar no fundo escurecido fora do cartão cancela, como no Discord.
document.body.addEventListener('mousedown', (e) => {
  if (e.target === document.body) window.picker.choose(null);
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.picker.choose(null);
  if (e.key === 'Enter' && chosen) choose(chosen);
});

refresh();
setInterval(refresh, 3000);
