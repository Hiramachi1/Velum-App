// Controle remoto: a ponte entre a página e o inputctl.exe, que é quem mexe no
// mouse, no teclado e nos controles virtuais.
//
// A página decide quem controla o quê (src/lib/controlHost.js), mas ela é um
// site, e um site não ganha o teclado do computador só por pedir. O que fica
// deste lado, fora do alcance dela:
//
//   - só vale com uma tela no ar, e só sobre a fonte escolhida no seletor;
//   - teclado e mouse exigem um "sim" numa janela do próprio app;
//   - o atalho Ctrl+Shift+X e a bandeja cortam tudo sem passar pela página;
//   - cada ordem é conferida antes de virar uma linha para o inputctl.

const { app, dialog, globalShortcut, ipcMain, Notification, screen, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const INPUTCTL = app.isPackaged
  ? path.join(process.resourcesPath, 'inputctl.exe')
  : path.join(__dirname, 'native', 'bin', 'inputctl.exe');

const PANIC = 'CommandOrControl+Shift+X';

// Só no desenvolvimento: o inputctl imprime em vez de mexer no computador.
const DRY = !app.isPackaged && process.env.VELUM_INPUT_DRY === '1';

// O último instalador do ViGEmBus. O hash é o que o winget publica para ele
// (ViGEm.ViGEmBus 1.22.0): um arquivo diferente não é aberto.
const DRIVER = {
  url: 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe',
  file: 'ViGEmBus_1.22.0_x64_x86_arm64.exe',
  sha256: '89220a7865076b342892f98865f3499fb7c4cfd673159e89d352c360fd014c6a',
};

const between = (min, max) => (n) => n >= min && n <= max;
const bit = between(0, 1);
const slot = between(0, 3);
const stick = between(-32768, 32767);
// needs: 'pc' mexe no computador e exige a confirmação; 'pad' é só um controle.
const ORDERS = {
  abs: { needs: 'pc', args: [between(0, 65535), between(0, 65535)] },
  rel: { needs: 'pc', args: [between(-8000, 8000), between(-8000, 8000)] },
  btn: { needs: 'pc', args: [between(0, 4), bit] },
  wheel: { needs: 'pc', args: [between(-1200, 1200), between(-1200, 1200)] },
  key: { needs: 'pc', args: [between(1, 0x7f), bit, bit] },
  plug: { needs: 'pad', args: [slot] },
  unplug: { needs: 'pad', args: [slot] },
  pad: {
    needs: 'pad',
    args: [slot, between(0, 0xffff), between(0, 255), between(0, 255), stick, stick, stick, stick],
  },
};

const cleanName = (raw) => (typeof raw === 'string' ? raw : '')
  .replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 32) || 'Convidado';

// getWindow: a janela do app. isPage(e): se a mensagem veio mesmo da página do
// Velum. onChange: algo que a bandeja mostra mudou.
function createControl({ getWindow, isPage, onChange, icon }) {
  let proc = null;
  let ready = null; // promessa do primeiro "ready"
  let source = null; // a fonte no ar, do desktopCapturer
  let driver = 'unknown';
  let players = []; // os números dos controles ligados neste PC
  let fixed = null; // qual deles o Windows não deixa mudar
  let controlling = []; // nomes de quem está com algum controle
  let typed = { scan: 0, at: 0 }; // a última tecla que veio de longe
  let installing = null;
  const allowed = new Set();

  const available = process.platform === 'win32' && fs.existsSync(INPUTCTL);

  function emit(event) {
    const wc = getWindow()?.webContents;
    if (wc && !wc.isDestroyed()) wc.send('velum:control-event', event);
  }

  const write = (line) => {
    if (proc?.stdin.writable) proc.stdin.write(`${line}\n`);
  };

  /* ---- alvo --------------------------------------------------------------- */

  // Uma tela vira o retângulo dela em pixels físicos; uma janela, o próprio
  // identificador, porque ela anda e muda de tamanho.
  function aim() {
    if (!source) return write('none');
    const [kind, id] = source.id.split(':');
    if (kind === 'window') return write(`window ${id}`);
    const displays = screen.getAllDisplays();
    const display = displays.find((d) => String(d.id) === String(source.display_id))
      ?? (displays.length === 1 ? displays[0] : null);
    // Sem saber qual tela é, clicar em qualquer uma seria pior que não clicar.
    if (!display) return write('none');
    const r = screen.dipToScreenRect(null, display.bounds);
    return write(`screen ${r.x} ${r.y} ${r.width} ${r.height}`);
  }

  /* ---- inputctl ----------------------------------------------------------- */

  function heard(line) {
    const [what, ...rest] = line.trim().split(' ');
    const n = rest.map(Number);
    switch (what) {
      case 'driver':
        // Enquanto se espera a instalação ele repete; só a mudança interessa.
        if (driver === rest[0]) return;
        [driver] = rest;
        emit({ type: 'driver', state: driver });
        return;
      case 'pad': emit({ type: 'pad', slot: n[0], player: n[1] || null }); return;
      case 'gone': emit({ type: 'gone', slot: n[0] }); return;
      case 'busy':
        players = rest[0] === '-' ? [] : rest[0].split(',').map(Number);
        fixed = n[1] || null;
        emit({ type: 'busy', players, fixed });
        return;
      case 'rumble': emit({ type: 'rumble', slot: n[0], lo: n[1], hi: n[2] }); return;
      case 'cursor': emit({ type: 'cursor', on: n[0] === 1 }); return;
      case 'blocked': emit({ type: 'blocked', why: rest[0] }); return;
      case 'dry': console.log(line.trim()); return;
      default:
    }
  }

  function start() {
    if (ready) return ready;
    if (!available) return Promise.resolve({ ok: false, driver, players, fixed });
    ready = new Promise((resolve) => {
      driver = 'unknown';
      const child = spawn(INPUTCTL, [String(process.pid), ...(DRY ? ['--dry'] : [])], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Sem isto o Windows o mata junto se o app cair, e a tecla que alguém
        // segurava fica presa. Solto, ele vê a entrada fechar, solta tudo e sai.
        detached: true,
      });
      proc = child;
      let rest = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (data) => {
        const lines = (rest + data).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (proc !== child && !line.startsWith('dry')) continue;
          if (line.trim() === 'ready') {
            aim();
            resolve({ ok: true, driver, players, fixed });
          } else heard(line);
        }
      });
      child.stderr.on('data', (d) => console.error(String(d).trim()));
      child.stdin.on('error', () => {}); // ele saiu enquanto escrevíamos
      const over = () => {
        resolve({ ok: false, driver, players, fixed });
        if (proc !== child) return;
        // Caiu sozinho. Quem controlava precisa saber que parou.
        proc = null;
        ready = null;
        allowed.clear();
        emit({ type: 'stopped', why: 'helper' });
      };
      child.on('exit', over);
      child.on('error', over);
    });
    return ready;
  }

  // Fechar a entrada é o que faz o inputctl soltar as teclas e desligar os
  // controles antes de sair; matá-lo direto deixaria uma tecla presa.
  function stop(why = null) {
    allowed.clear();
    const child = proc;
    proc = null;
    ready = null;
    if (child) {
      child.stdin.end();
      setTimeout(() => { if (child.exitCode === null) child.kill(); }, 5000).unref();
    }
    if (why) emit({ type: 'stopped', why });
  }

  /* ---- quem está controlando ------------------------------------------------ */

  function report(names) {
    const before = controlling.length;
    controlling = names;
    // O atalho só existe enquanto alguém controla: no resto do tempo a
    // combinação é de quem quiser usar.
    if (controlling.length && !globalShortcut.isRegistered(PANIC)) {
      const ok = globalShortcut.register(PANIC, () => cut('shortcut'));
      if (!ok && !before) emit({ type: 'noshortcut' });
    } else if (!controlling.length) {
      globalShortcut.unregister(PANIC);
    }
    onChange();
  }

  function cut(why) {
    const had = controlling.length > 0;
    stop(why);
    report([]);
    if (had && !getWindow()?.isFocused()) notify('Controle remoto desligado.');
  }

  function notify(body) {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: 'Velum', body, icon, silent: true });
    n.on('click', () => {
      const win = getWindow();
      if (win?.isMinimized()) win.restore();
      win?.show();
      win?.focus();
    });
    n.show();
  }

  /* ---- driver dos controles virtuais ------------------------------------------ */

  async function install() {
    const win = getWindow();
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Baixar e instalar', 'Cancelar'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      title: 'Velum',
      message: 'Instalar o driver de controle virtual?',
      detail: 'Para um jogo enxergar o controle de quem está longe, o Windows precisa do driver '
        + 'ViGEmBus, o mesmo usado por outros programas de jogo remoto. Ele é gratuito e de '
        + 'terceiros, e parou de receber atualizações em 2023.\n\n'
        + `Arquivo: ${DRIVER.file} (6 MB), do GitHub do autor.\n`
        + 'O Windows vai pedir permissão de administrador.',
    });
    if (response !== 0) return { ok: false, why: 'cancel' };

    let data;
    try {
      const res = await fetch(DRIVER.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      console.error('driver:', err.message);
      return { ok: false, why: 'network' };
    }
    if (crypto.createHash('sha256').update(data).digest('hex') !== DRIVER.sha256) {
      return { ok: false, why: 'hash' };
    }
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'velum-')), DRIVER.file);
    fs.writeFileSync(file, data);
    if (await shell.openPath(file)) return { ok: false, why: 'open' };

    // O instalador corre por conta própria; quem diz que deu certo é o driver.
    const until = Date.now() + 10 * 60 * 1000;
    const timer = setInterval(() => {
      if (driver === 'ok' || Date.now() > until) clearInterval(timer);
      else write('probe');
    }, 2000);
    return { ok: true };
  }

  /* ---- a página --------------------------------------------------------------- */

  ipcMain.handle('velum:control-start', (e) => (
    isPage(e) ? start() : { ok: false, driver, players, fixed }
  ));

  ipcMain.handle('velum:control-allow', async (e, id, name) => {
    if (!isPage(e) || typeof id !== 'string' || !source || !proc) return false;
    if (allowed.has(id)) return true;
    const who = cleanName(name);
    const child = proc;
    const asked = source;
    const { response } = await dialog.showMessageBox(getWindow(), {
      type: 'warning',
      buttons: ['Deixar controlar', 'Cancelar'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Velum',
      message: `Deixar ${who} usar o teclado e o mouse deste computador?`,
      detail: `${source.id.startsWith('window:')
        ? 'Os comandos só valem na janela que você está compartilhando.'
        : 'Com a tela inteira no ar, essa pessoa pode fazer quase tudo o que você pode: '
          + 'abrir arquivos, mandar mensagens, instalar programas. Só aceite de quem você confia.'}\n\n`
        + 'Ctrl+Shift+X corta o controle a qualquer momento.',
    });
    // Enquanto a pergunta estava na tela, tudo pode ter acabado ou mudado.
    if (response !== 0 || proc !== child || source !== asked) return false;
    allowed.add(id);
    return true;
  });

  ipcMain.on('velum:control-forget', (e, id) => { if (isPage(e)) allowed.delete(id); });
  ipcMain.on('velum:control-stop', (e) => { if (isPage(e)) stop(); });

  ipcMain.on('velum:control-report', (e, names) => {
    if (isPage(e) && Array.isArray(names)) report(names.slice(0, 20).map(cleanName));
  });

  ipcMain.on('velum:control-ask', (e, name) => {
    if (isPage(e) && !getWindow()?.isFocused()) notify(`${cleanName(name)} quer jogar com você.`);
  });

  ipcMain.on('velum:control-send', (e, order) => {
    if (!proc || !source || !isPage(e) || !Array.isArray(order)) return;
    const [op, ...args] = order;
    const rule = Object.hasOwn(ORDERS, op) ? ORDERS[op] : null;
    if (!rule || args.length !== rule.args.length) return;
    if (!args.every((n, i) => Number.isInteger(n) && rule.args[i](n))) return;
    // Soltar passa sempre: o inputctl só solta o que ele mesmo apertou.
    const release = (op === 'key' && !args[2]) || (op === 'btn' && !args[1]);
    if (rule.needs === 'pc' && !allowed.size && !release) return;
    if (op === 'key' && args[2]) typed = { scan: args[0], at: Date.now() };
    write(`${op} ${args.join(' ')}`);
  });

  ipcMain.handle('velum:control-driver', (e) => {
    if (!isPage(e)) return { ok: false, why: 'cancel' };
    installing ??= install().finally(() => { installing = null; });
    return installing;
  });

  // Mudar resolução, escala ou monitor muda o retângulo da tela no ar.
  for (const ev of ['display-metrics-changed', 'display-added', 'display-removed']) {
    screen.on(ev, () => { if (source?.id.startsWith('screen:')) aim(); });
  }

  return {
    // A fonte que o seletor devolveu, ou null quando nada está no ar.
    setSource(next) {
      // Quem recebeu o teclado para uma janela não o recebeu para a tela toda:
      // é outra pergunta, e o host a responde de novo.
      if (source?.id.startsWith('window:') && next?.id.startsWith('screen:') && allowed.size) {
        allowed.clear();
        emit({ type: 'revoked' });
      }
      source = next;
      if (source) aim();
      else if (proc) cut('share');
    },
    cut,
    controlling: () => controlling,
    // Se um atalho global acabou de ser apertado por quem está longe: ele vale
    // para o computador todo e não distingue de quem veio a tecla.
    typedRemotely: (scan) => typed.scan === scan && Date.now() - typed.at < 400,
  };
}

module.exports = { createControl };
