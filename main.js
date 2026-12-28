// Velum para desktop.
//
// O app abre o mesmo site (velum.hiramachi.dev) e fala com o mesmo Worker. O
// que muda é só a captura: o getDisplayMedia() da página continua sendo
// chamado igual, mas aqui ele passa pelo setDisplayMediaRequestHandler, que
// troca o diálogo do Chromium pelo nosso seletor e liga o áudio do sistema
// (loopback) para qualquer fonte, inclusive uma janela. Quem assiste recebe
// WebRTC comum, então app e navegador se veem nos dois sentidos.

const {
  app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, Notification, screen,
  session, shell, Tray,
} = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFile, spawn } = require('node:child_process');

const { createControl } = require('./control.js');
const { findGame } = require('./game.js');
const { createPip } = require('./pip.js');

const ORIGIN = process.env.VELUM_URL || 'https://velum.hiramachi.dev';
const PROTOCOL = 'velum';
const { origin: SITE, host: SITE_HOST } = new URL(ORIGIN);
// O Vite injeta scripts na página e a recarrega por WebSocket; nele a política
// de scripts do app (ver guardContent) impediria a página de abrir.
const VITE = SITE.endsWith(':5173');

let win = null;
let picker = null;
// O que a página diz que se perde ao recarregar ou fechar (ver preload).
let leaveWarning = null;
// O endereço que não carregou, para a tela sem conexão tentar de novo.
let failedUrl = ORIGIN;
let tray = null;
// Se a tela está sendo compartilhada agora (a página informa, ver preload).
let sharing = false;
// Se o último liga/desliga veio do atalho global, para avisar o resultado.
let fromShortcut = false;
// Se a página está mandando as teclas para outro computador agora.
let capturing = false;
// O controle remoto (ver control.js); existe depois que o app fica pronto.
let control = null;
// As janelas de picture-in-picture (ver pip.js); idem.
let pip = null;

const ICON = path.join(__dirname, 'build', 'icon.png');

function showWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/* ---- bandeja --------------------------------------------------------------
   O ícone mostra se a tela está indo para alguém e dá o liga/desliga sem
   precisar achar a janela, o que importa justamente quando ela está atrás de
   um jogo. */
function updateTray() {
  if (!tray) return;
  const controlling = control?.controlling() ?? [];
  tray.setToolTip(controlling.length
    ? `Velum: ${controlling.join(', ')} no controle`.slice(0, 120)
    : sharing ? 'Velum: compartilhando a tela' : 'Velum');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir o Velum', click: showWindow },
    {
      label: sharing ? 'Parar de compartilhar' : 'Compartilhar a tela',
      accelerator: 'CommandOrControl+Shift+S',
      enabled: !!win && !win.isDestroyed(),
      click: () => win?.webContents.send('velum:toggle-share'),
    },
    ...(controlling.length ? [{
      label: 'Parar o controle remoto',
      accelerator: 'CommandOrControl+Shift+X',
      click: () => control.cut('tray'),
    }] : []),
    { type: 'separator' },
    { label: 'Sair', click: () => app.quit() },
  ]));
}

function createTray() {
  tray = new Tray(ICON);
  tray.on('click', showWindow);
  updateTray();
}

// Um link velum://room?r=abc vira https://velum.hiramachi.dev/room?r=abc.
function urlFromDeepLink(link) {
  try {
    const u = new URL(link);
    const rest = `${u.host}${u.pathname}`.replace(/^\/+/, '');
    return `${ORIGIN}/${rest}${u.search}`;
  } catch {
    return ORIGIN;
  }
}

const deepLinkIn = (argv) => argv.find((a) => a.startsWith(`${PROTOCOL}://`));
// A origem inteira, não o começo do texto: "https://velum.hiramachi.dev.x.com"
// começa igual e é de outra pessoa.
const ours = (url) => {
  try {
    return new URL(url).origin === SITE;
  } catch {
    return false;
  }
};
// Se uma mensagem veio da página do Velum, no quadro principal da janela.
const isPage = (e) => !!win && !win.isDestroyed() && e.sender === win.webContents
  && e.senderFrame === win.webContents.mainFrame && ours(e.senderFrame.url);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const link = deepLinkIn(argv);
    if (!win) return;
    if (link) win.loadURL(urlFromDeepLink(link));
    if (win.isMinimized()) win.restore();
    win.focus();
  });
}

if (process.defaultApp && process.argv[1]) {
  app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient(PROTOCOL);
}

// A captura não pode ser estrangulada quando a janela fica atrás de um jogo.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
// Sem isto a qualidade Jogo sai pelo processador. O Chromium trata uma tela em
// movimento como câmera e abre o codificador da placa esperando quadros que já
// estão nela; os da captura não estão, e ele desiste da placa no primeiro. A
// página sabe que pode contar com isto pelo hardwareMotion do preload.
app.commandLine.appendSwitch('disable-video-capture-use-gpu-memory-buffer');

/* ---- tamanho e posição da janela ----------------------------------------- */
// Guardados em userData/window-state.json: o retângulo "normal" (o de antes de
// maximizar) e se estava maximizada, para reabrir do mesmo jeito.
const STATE_FILE = () => path.join(app.getPath('userData'), 'window-state.json');

function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
    const ok = ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(s[k]));
    if (!ok) return null;
    // Um monitor que foi desconectado deixaria a janela fora da tela: só vale
    // se a barra de título cair, ao menos em parte, numa área visível.
    const visible = screen.getAllDisplays().some(({ workArea: a }) => (
      s.x < a.x + a.width - 100 && s.x + s.width > a.x + 100
      && s.y >= a.y - 10 && s.y < a.y + a.height - 50
    ));
    if (!visible) return { width: s.width, height: s.height, maximized: !!s.maximized };
    return { x: s.x, y: s.y, width: s.width, height: s.height, maximized: !!s.maximized };
  } catch {
    return null; // primeira vez, ou arquivo estragado: o tamanho padrão
  }
}

function saveWindowState() {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try {
    const b = win.getNormalBounds();
    fs.writeFileSync(STATE_FILE(), JSON.stringify({ ...b, maximized: win.isMaximized() }));
  } catch {
    // disco cheio ou sem permissão: perder isso não vale um erro
  }
}

function createWindow() {
  const saved = loadWindowState();
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    ...(saved && { width: saved.width, height: saved.height }),
    ...(saved && 'x' in saved && { x: saved.x, y: saved.y }),
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#0b0b0f',
    title: 'Velum',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    // Sem barra nativa nem botões nativos: o header da página é a barra de
    // título inteira (arrastável, com minimizar/maximizar/fechar em HTML, ver
    // velum:window). A borda e a sombra do Windows continuam, e com elas o
    // redimensionar e o encaixe nas laterais.
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      // O AudioContext do áudio por aplicativo nasce depois do seletor, já
      // fora do gesto do usuário; sem isso ele ficaria suspenso.
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  // Links externos (termos, anúncios) abrem no navegador, não dentro do app.
  // A única janela que a página abre é a de picture-in-picture.
  win.webContents.setWindowOpenHandler((details) => {
    const floating = ours(win.webContents.getURL()) && pip.request(details);
    if (floating) return floating;
    if (!ours(details.url)) shell.openExternal(details.url);
    return { action: 'deny' };
  });
  win.webContents.on('did-create-window', (child, { frameName }) => pip.adopt(child, frameName));
  win.webContents.on('will-navigate', (e, url) => {
    if (ours(url)) return;
    e.preventDefault();
    shell.openExternal(url);
  });

  // Sem menu, o Chromium perde o F5 e o Ctrl+R: recarregar fica por nossa conta.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || capturing) return;
    const key = input.key.toLowerCase();
    if (key === 'f5' || ((input.control || input.meta) && key === 'r')) {
      e.preventDefault();
      win.webContents.reload();
    }
  });

  // Com algo ao vivo a página segura o beforeunload, e o Electron, em vez de
  // descarregar, avisa aqui: é a hora de perguntar. Vale para o botão de
  // recarregar, F5, Ctrl+R e fechar a janela. O 'close' chega antes do
  // beforeunload, então dá para saber qual dos dois é.
  let closing = false;
  win.on('close', () => { closing = true; });
  win.webContents.on('will-prevent-unload', (e) => {
    const leaving = closing;
    closing = false;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: [leaving ? 'Fechar' : 'Recarregar', 'Cancelar'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Velum',
      message: leaving ? 'Fechar o Velum agora?' : 'Recarregar a página agora?',
      detail: leaveWarning ?? 'O que está ao vivo será encerrado.',
    });
    if (choice === 0) {
      leaveWarning = null;
      e.preventDefault(); // aqui, preventDefault é o "pode seguir"
    }
  });

  // O site não carregou (sem internet, DNS, servidor fora): em vez da página
  // em branco do Chromium, que nem barra de título teria, a tela local de sem
  // conexão. Ela tenta de novo sozinha e pelo botão (velum:retry). O -3 é uma
  // navegação abortada por outra, não uma falha.
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || !ours(url)) return;
    failedUrl = url;
    leaveWarning = null;
    win.loadFile(path.join(__dirname, 'offline.html'), { query: { origin: ORIGIN } });
  });

  // Uma página nova ainda não compartilha nada; ela mesma avisa quando sim.
  win.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    sharing = false;
    capturing = false;
    control.setSource(null);
    pip.closeAll();
    updateTray();
  });
  // Quem está olhando a janela vê o resultado do atalho na própria página.
  win.on('focus', () => { fromShortcut = false; });

  if (saved?.maximized) win.maximize();
  // Salva ao mexer (com folga, arrastar dispara dezenas de eventos) e ao fechar.
  let saveTimer = null;
  const saveSoon = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveWindowState, 500);
  };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, saveSoon);
  win.on('close', () => {
    clearTimeout(saveTimer);
    saveWindowState();
  });

  // O botão de maximizar troca de ícone conforme o estado.
  const sendMaximized = () => win?.webContents.send('velum:maximized', win.isMaximized());
  win.on('maximize', sendMaximized);
  win.on('unmaximize', sendMaximized);

  const link = deepLinkIn(process.argv);
  win.loadURL(link ? urlFromDeepLink(link) : ORIGIN);
  win.on('closed', () => {
    win = null;
    sharing = false;
    control.setSource(null);
    pip.closeAll();
    updateTray();
  });
}

/* Dentro do app só roda código do Velum. O site carrega o script do AdSense em
   todas as páginas, e no navegador ele só alcança a própria aba; aqui a página
   conversa com o computador (window.velumDesktop), e com o controle remoto isso
   inclui o teclado. Então nada de outro endereço carrega, e a política abaixo
   recusa também script embutido na página. */
function guardContent() {
  const { webRequest } = session.defaultSession;
  webRequest.onBeforeRequest((details, done) => {
    const { protocol, host } = new URL(details.url);
    done({ cancel: /^(https?|wss?):$/.test(protocol) && host !== SITE_HOST });
  });
  if (VITE) return;
  webRequest.onHeadersReceived((details, done) => {
    if (details.resourceType !== 'mainFrame' || !ours(details.url)) return done({});
    return done({
      responseHeaders: {
        ...details.responseHeaders,
        // blob: é o worklet do áudio por aplicativo (src/lib/media.js).
        'Content-Security-Policy': ["script-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-src 'none'"],
      },
    });
  });
}

// Câmera, microfone e captura só para o próprio Velum.
function guardPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, done) => {
    const allowed = [
      'media', 'display-capture', 'clipboard-sanitized-write', 'fullscreen',
      // Para controlar o computador de outra pessoa a partir do app.
      'pointerLock', 'keyboardLock',
    ];
    done(ours(wc.getURL()) && allowed.includes(permission));
  });

  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!ours(request.securityOrigin ?? request.frame?.url)) return callback({});
    try {
      const picked = await takeGame() ?? await pickSource();
      stopAppAudio();
      if (!picked) return callback({});
      const { source, withAudio, muted } = picked;
      // Quem controla só alcança o que está sendo mostrado.
      control.setSource(source);
      const wantsAudio = withAudio && request.audioRequested !== false && process.platform === 'win32';
      // Janela: só o som daquele programa. Tela: tudo menos o próprio Velum,
      // para quem está numa sala não devolver a voz dos outros como eco, e
      // menos os apps que a pessoa desmarcou no seletor.
      // Ambos chegam à página pelo IPC (ver startAppAudio), não pelo Chromium.
      if (wantsAudio && startAppAudio(source, muted)) return callback({ video: source });
      // Windows antigo: o som do sistema inteiro, como antes.
      return callback({ video: source, ...(wantsAudio ? { audio: 'loopback' } : {}) });
    } catch {
      return callback({});
    }
  }, { useSystemPicker: false });

  ipcMain.on('velum:audio-stop', () => stopAppAudio());

  // A página recebe só o nome, e só pode pedir "o jogo": qual janela é essa quem
  // decide é o app, então isto não serve para mostrar outra coisa sem o seletor.
  ipcMain.handle('velum:game-open', async (e) => {
    if (!isPage(e)) return null;
    const game = await openGame();
    return game && { name: game.name, minimized: game.minimized };
  });
  ipcMain.handle('velum:game-share', (e) => {
    if (isPage(e)) gameAsked = Date.now();
  });

  ipcMain.on('velum:leave-warning', (e, text) => {
    if (win && !win.isDestroyed() && e.sender === win.webContents) {
      leaveWarning = typeof text === 'string' ? text : null;
    }
  });

  ipcMain.on('velum:share-state', (e, on) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    const changed = sharing !== !!on;
    // Só na descida: a página também manda um "não" logo antes do primeiro
    // "sim", quando a fonte já foi escolhida e está para entrar no ar.
    if (sharing && !on) control.setSource(null);
    sharing = !!on;
    updateTray();
    // Quem apertou o atalho com a janela escondida não vê a página: avisa.
    if (changed && fromShortcut && !win.isFocused() && Notification.isSupported()) {
      new Notification({
        title: 'Velum',
        body: sharing ? 'Compartilhamento de tela ligado.' : 'Compartilhamento de tela desligado.',
        icon: ICON,
        silent: true,
      }).show();
    }
    if (changed) fromShortcut = false;
  });

  ipcMain.on('velum:capturing', (e, on) => {
    if (win && !win.isDestroyed() && e.sender === win.webContents) capturing = !!on;
  });

  ipcMain.on('velum:retry', (e) => {
    if (win && !win.isDestroyed() && e.sender === win.webContents) win.loadURL(failedUrl);
  });

  // Botões de janela do header (a janela não tem os nativos).
  ipcMain.on('velum:window', (e, action) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') (win.isMaximized() ? win.unmaximize() : win.maximize());
    else if (action === 'close') win.close();
    else if (action === 'state') e.sender.send('velum:maximized', win.isMaximized());
  });
}

/* ---- jogo aberto ---------------------------------------------------------- */

// Quando a página pediu para compartilhar o jogo, sem o seletor. Vale uma vez, e
// por pouco tempo: um pedido esquecido não pode decidir a próxima captura.
let gameAsked = 0;

const openGame = () => (process.platform === 'win32' && fs.existsSync(AUDIOCAP)
  ? findGame(AUDIOCAP)
  : Promise.resolve(null));

// Os ids do desktopCapturer são "window:<hwnd>:0".
const isWindow = (source, hwnd) => source.id.startsWith(`window:${hwnd}:`);

async function takeGame() {
  const asked = Date.now() - gameAsked < 10_000;
  gameAsked = 0;
  if (!asked) return null;
  const [game, windows] = await Promise.all([
    openGame(),
    desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } }),
  ]);
  const source = game && windows.find((s) => isWindow(s, game.hwnd));
  return source ? { source, withAudio: true, muted: [] } : null;
}

/* ---- áudio por aplicativo ------------------------------------------------ */

// O loopback por processo chegou no Windows 10 2004 (build 19041).
const perAppAudio = process.platform === 'win32' && Number(os.release().split('.')[2]) >= 19041;
const AUDIOCAP = app.isPackaged
  ? path.join(process.resourcesPath, 'audiocap.exe')
  : path.join(__dirname, 'native', 'bin', 'audiocap.exe');

let audioProc = null;

function stopAppAudio() {
  if (!audioProc) return;
  audioProc.kill();
  audioProc = null;
}

// Apps com áudio agora, para o seletor deixar tirar alguns do som da tela
// inteira. Fora da lista: o próprio Velum e o audiocap (de qualquer Velum
// aberto), que aparecem como sessão de áudio mas não são o que alguém quer ouvir.
function listAudioApps() {
  if (!perAppAudio || !fs.existsSync(AUDIOCAP)) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(AUDIOCAP, ['list'], { windowsHide: true, timeout: 4000, encoding: 'utf8' }, async (err, out) => {
      if (err) return resolve([]);
      const apps = [];
      for (const line of out.split('\n')) {
        const [pid, file] = line.trim().split('\t');
        if (!pid || !file || Number(pid) === process.pid) continue;
        const exe = path.basename(file);
        if (/^audiocap\.exe$/i.test(exe)) continue;
        if (exe.toLowerCase() === path.basename(process.execPath).toLowerCase()) continue;
        const base = exe.replace(/\.exe$/i, '');
        let icon = null;
        try {
          icon = (await app.getFileIcon(file, { size: 'small' })).toDataURL();
        } catch { /* sem ícone */ }
        apps.push({ pid: Number(pid), key: exe.toLowerCase(), name: base[0].toUpperCase() + base.slice(1), icon });
      }
      apps.sort((a, b) => a.name.localeCompare(b.name));
      resolve(apps);
    });
  });
}

// muted: pids (raízes) dos apps que a pessoa tirou do som da tela inteira.
function startAppAudio(source, muted = []) {
  if (!perAppAudio || !win || !fs.existsSync(AUDIOCAP)) return false;
  // Ids do desktopCapturer: "window:<hwnd>:0" e "screen:<n>:0".
  const [kind, id] = source.id.split(':');
  // Sem nada tirado, o "tudo menos o Velum" de sempre, que pega também os
  // sons do sistema. Com algo tirado, cada app que sobrou é capturado à parte.
  const args = kind === 'window'
    ? ['window', id]
    : muted.length
      ? ['mix', [process.pid, ...muted].join(',')]
      : ['exclude', String(process.pid)];

  const proc = spawn(AUDIOCAP, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  audioProc = proc;
  const target = win.webContents;
  let rest = Buffer.alloc(0);
  // ~20 ms por mensagem: menos IPC sem acrescentar atraso perceptível.
  const CHUNK = 48000 * 8 / 50;

  proc.stdout.on('data', (data) => {
    if (audioProc !== proc || target.isDestroyed()) return;
    rest = rest.length ? Buffer.concat([rest, data]) : data;
    if (rest.length < CHUNK) return;
    // Só quadros inteiros (8 bytes: 2 canais float32).
    const usable = rest.length - (rest.length % 8);
    target.send('velum:audio', rest.subarray(0, usable));
    rest = rest.subarray(usable);
  });
  proc.stderr.on('data', (d) => console.error(String(d).trim()));
  proc.on('exit', () => {
    if (audioProc === proc) audioProc = null;
    if (!target.isDestroyed()) target.send('velum:audio-end');
  });
  proc.on('error', () => {});
  return true;
}

// Abre o seletor e resolve com a fonte escolhida, ou null se cancelar.
function pickSource() {
  if (picker) {
    picker.focus();
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let sources = [];
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      ipcMain.removeHandler('picker:sources');
      ipcMain.removeHandler('picker:apps');
      ipcMain.removeAllListeners('picker:choose');
      if (picker && !picker.isDestroyed()) picker.close();
      picker = null;
      resolve(value);
    };

    ipcMain.handle('picker:sources', async () => {
      const [found, game] = await Promise.all([
        desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: { width: 400, height: 225 },
          fetchWindowIcons: true,
        }),
        openGame(),
      ]);
      sources = found;
      const own = [win?.getMediaSourceId?.(), ...pip.sourceIds()];
      return sources
        .filter((s) => !own.includes(s.id))
        .map((s) => ({
          id: s.id,
          game: !!game && isWindow(s, game.hwnd),
          name: s.name,
          kind: s.id.startsWith('screen:') ? 'screen' : 'window',
          thumb: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
          icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
        }));
    });
    ipcMain.handle('picker:apps', () => listAudioApps());
    ipcMain.on('picker:choose', (_e, id, withAudio, muted) => {
      const source = id ? sources.find((s) => s.id === id) : null;
      const pids = Array.isArray(muted) ? muted.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
      finish(source ? { source, withAudio: withAudio !== false, muted: pids } : null);
    });

    // Um modal no estilo do Discord: uma janela sem moldura e transparente
    // que cobre o app, com o fundo escurecido e o cartão no meio.
    const area = win && !win.isDestroyed() ? win.getContentBounds() : null;
    picker = new BrowserWindow({
      parent: win ?? undefined,
      modal: !!win,
      ...(area ?? { width: 960, height: 680 }),
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      title: 'Escolha o que compartilhar',
      webPreferences: {
        preload: path.join(__dirname, 'picker-preload.js'),
        contextIsolation: true,
        sandbox: true,
      },
    });
    picker.loadFile(path.join(__dirname, 'picker.html'));
    picker.on('closed', () => finish(null));
  });
}

/* Atualização automática pelos releases do GitHub. Baixa em segundo plano e
   instala quando o app fecha; se a pessoa preferir, reinicia na hora. Sem
   assinatura de código o Windows ainda aceita a atualização, porque é o
   próprio instalador já confiado que a aplica. */
function checkForUpdates() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', () => {}); // sem rede ou sem release: tenta de novo depois
  autoUpdater.on('update-downloaded', async (info) => {
    if (!win || win.isDestroyed()) return;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      buttons: ['Reiniciar agora', 'Depois'],
      defaultId: 0,
      cancelId: 1,
      title: 'Atualização pronta',
      message: `O Velum ${info.version} foi baixado.`,
      detail: 'Ele é instalado quando você fechar o app, ou agora se preferir reiniciar.',
    });
    if (response === 0) autoUpdater.quitAndInstall();
  });
  autoUpdater.checkForUpdates().catch(() => {});
  // Quem deixa o app aberto por dias também recebe.
  setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  // Sem isso o Windows não mostra as notificações de um app não instalado
  // (npm run dev) e agrupa as do instalado sob um nome genérico.
  app.setAppUserModelId('dev.hiramachi.velum');
  control = createControl({ getWindow: () => win, isPage, onChange: updateTray, icon: ICON });
  pip = createPip({ getWindow: () => win, isPage, onBack: showWindow, icon: ICON });
  createTray();
  guardContent();
  guardPermissions();
  createWindow();
  checkForUpdates();

  // Ctrl+Shift+S liga/desliga o compartilhamento de qualquer lugar.
  globalShortcut.register('CommandOrControl+Shift+S', () => {
    // Quem controla de longe também tem um Ctrl+Shift+S, e nele é outra coisa.
    if (control.typedRemotely(0x1f)) return;
    fromShortcut = true;
    win?.webContents.send('velum:toggle-share');
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopAppAudio();
  control?.cut('quit');
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
