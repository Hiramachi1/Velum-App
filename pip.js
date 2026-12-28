// Picture-in-picture do app, com quantas janelas a pessoa quiser.
//
// O Chromium só mantém um picture-in-picture por vez: abrir o segundo fecha o
// primeiro. Aqui cada vídeo ganha uma janela pequena, sem moldura e sempre por
// cima. Ela nasce de um window.open vazio da própria página, que desenha o vídeo
// dentro (src/ui/Pip.jsx, no site): é o mesmo processo e o mesmo vídeo já
// decodificado, sem nada a mais pela rede. Ao app cabe o que uma página não
// consegue: ficar por cima, escolher o canto, manter a proporção e se mover.

const { ipcMain, screen } = require('electron');

// Só uma janela vazia com este nome abre; qualquer outra continua barrada.
const NAME = /^velum-pip-[\w-]{1,64}$/;
const MARGIN = 16;
// Quanto da tela uma janela nova pode ocupar.
const SHARE = { width: 0.24, height: 0.36 };

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width
  && a.y < b.y + b.height && b.y < a.y + a.height;

// O tamanho com esta proporção que cabe no espaço.
function fitInto(ratio, width, height) {
  const w = Math.min(width, height * ratio);
  return { width: Math.round(w), height: Math.round(w / ratio) };
}

function keepInside(b, area) {
  return {
    ...b,
    x: Math.max(area.x, Math.min(b.x, area.x + area.width - b.width)),
    y: Math.max(area.y, Math.min(b.y, area.y + area.height - b.height)),
  };
}

// O primeiro lugar livre, do canto de baixo à direita para cima, e depois a
// coluna ao lado. Sem lugar livre, em cascata a partir do canto.
function freeSpot(size, area, taken) {
  const right = area.x + area.width - size.width - MARGIN;
  const bottom = area.y + area.height - size.height - MARGIN;
  for (let x = right; x >= area.x; x -= size.width + MARGIN) {
    for (let y = bottom; y >= area.y; y -= size.height + MARGIN) {
      const spot = { x, y, ...size };
      if (!taken.some((b) => overlaps(b, spot))) return spot;
    }
  }
  const step = (taken.length % 8) * 28;
  return keepInside({ x: right - step, y: bottom - step, ...size }, area);
}

// getWindow: a janela do app. isPage(e): se a mensagem veio mesmo da página do
// Velum. onBack: a pessoa pediu para voltar à janela do app.
function createPip({ getWindow, isPage, onBack, icon }) {
  const open = new Map(); // nome -> { win, ratio, grip }

  // A resposta ao window.open da página, ou null se o pedido não é este.
  function request({ url, frameName }) {
    if (!NAME.test(frameName) || (url !== '' && url !== 'about:blank')) return null;
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: false, // até ter o tamanho do vídeo (ver fit)
        frame: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        minWidth: 120,
        minHeight: 90,
        backgroundColor: '#000000',
        title: 'Velum',
        icon,
      },
    };
  }

  function adopt(win, name) {
    if (!NAME.test(name)) return;
    open.set(name, { win, ratio: null, grip: null });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Um arquivo ou link solto em cima não pode virar o conteúdo da janela.
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('closed', () => {
      open.delete(name);
      const page = getWindow()?.webContents;
      if (page && !page.isDestroyed()) page.send('velum:pip-closed', name);
    });
  }

  // O vídeo tem este tamanho: na primeira vez mostra a janela, e depois só muda
  // o formato dela, quando quem compartilha troca de fonte.
  function fit(pip, width, height) {
    if (!(width > 0 && height > 0)) return;
    const ratio = Math.max(0.3, Math.min(4, width / height));
    if (pip.ratio && Math.abs(pip.ratio - ratio) < 0.01) return;
    const first = !pip.ratio;
    pip.ratio = ratio;
    if (first) {
      const { workArea } = screen.getDisplayMatching(getWindow().getBounds());
      const size = fitInto(ratio, workArea.width * SHARE.width, workArea.height * SHARE.height);
      const taken = [...open.values()].filter((p) => p !== pip && p.ratio).map((p) => p.win.getBounds());
      pip.win.setBounds(freeSpot(size, workArea, taken));
    } else {
      const now = pip.win.getBounds();
      const side = Math.max(now.width, now.height);
      const { workArea } = screen.getDisplayMatching(now);
      pip.win.setBounds(keepInside({ x: now.x, y: now.y, ...fitInto(ratio, side, side) }, workArea));
    }
    pip.win.setAspectRatio(ratio);
    // Sem tomar o foco de quem está digitando ou jogando.
    if (first) pip.win.showInactive();
  }

  const actions = {
    fit,
    // A janela segue o cursor a partir de onde foi pega. O tamanho vai junto e
    // fixo: relido a cada passo, ele cresce sozinho numa tela com escala.
    grab(pip) {
      pip.grip = { cursor: screen.getCursorScreenPoint(), bounds: pip.win.getBounds() };
    },
    drag(pip) {
      if (!pip.grip) return;
      const { cursor, bounds } = pip.grip;
      const at = screen.getCursorScreenPoint();
      pip.win.setBounds({ ...bounds, x: bounds.x + at.x - cursor.x, y: bounds.y + at.y - cursor.y });
    },
    back(pip) {
      pip.win.close();
      onBack();
    },
  };

  ipcMain.on('velum:pip', (e, action, name, ...args) => {
    const pip = isPage(e) ? open.get(name) : null;
    if (!pip || pip.win.isDestroyed() || !Object.hasOwn(actions, action)) return;
    actions[action](pip, ...args.map(Number));
  });

  return {
    request,
    adopt,
    // A página foi embora, e com ela quem desenhava o conteúdo.
    closeAll() {
      for (const { win } of [...open.values()]) if (!win.isDestroyed()) win.destroy();
    },
    // Para o seletor de tela não oferecer estas janelas.
    sourceIds: () => [...open.values()].map(({ win }) => win.getMediaSourceId()),
  };
}

module.exports = { createPip };
