// O jogo da Steam que está aberto agora, para compartilhar sem procurar a janela.
//
// Não precisa da Steam para saber: ela instala tudo em steamapps\common, então
// uma janela cujo programa mora ali é de um jogo. O nome bonito sai do
// appmanifest que a Steam deixa ao lado.

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

const INSTALLED = /^(.+\\steamapps)\\common\\([^\\]+)\\/i;

// Vêm pela Steam e abrem janelas, mas ninguém joga. Pelo nome da pasta.
const NOT_GAMES = new Set([
  'wallpaper_engine', 'steamvr', 'steamworks shared', 'lossless scaling',
  'borderless gaming', 'soundpad', 'obs studio', 'blender',
]);

// Uma linha por janela, como o "audiocap windows" escreve.
function parseWindows(text) {
  const windows = [];
  for (const line of text.split('\n')) {
    const [hwnd, width, height, minimized, exe] = line.trim().split('\t');
    if (!/^\d+$/.test(hwnd) || !exe) continue;
    windows.push({
      hwnd, exe, area: Number(width) * Number(height), minimized: minimized === '1',
    });
  }
  return windows;
}

// A janela do jogo: visível antes de minimizada, e a maior, porque muito jogo
// abre junto um launcher ou um console.
function chooseGame(windows) {
  const games = windows.flatMap((w) => {
    const [, library, folder] = INSTALLED.exec(w.exe) ?? [];
    return folder && !NOT_GAMES.has(folder.toLowerCase()) ? [{ ...w, library, folder }] : [];
  });
  games.sort((a, b) => (a.minimized - b.minimized) || (b.area - a.area));
  return games[0] ?? null;
}

const field = (manifest, key) => new RegExp(`"${key}"\\s+"([^"]*)"`, 'i').exec(manifest)?.[1] ?? null;

const names = new Map(); // pasta do jogo -> nome; não muda com o app aberto

async function gameName({ library, folder }) {
  const key = `${library}\\${folder}`.toLowerCase();
  if (names.has(key)) return names.get(key);
  let name = folder;
  try {
    for (const file of await fs.readdir(library)) {
      if (!/^appmanifest_\d+\.acf$/i.test(file)) continue;
      const manifest = await fs.readFile(path.join(library, file), 'utf8').catch(() => '');
      if (field(manifest, 'installdir')?.toLowerCase() !== folder.toLowerCase()) continue;
      name = field(manifest, 'name')?.replace(/[™®©]/g, '').trim() || folder;
      break;
    }
  } catch {
    // Sem acesso à biblioteca: o nome da pasta serve.
  }
  names.set(key, name);
  return name;
}

// helper: o caminho do audiocap.exe. Resolve { hwnd, name, minimized } ou null.
function findGame(helper) {
  return new Promise((resolve) => {
    execFile(helper, ['windows'], { windowsHide: true, timeout: 4000, encoding: 'utf8' }, async (err, out) => {
      const game = err ? null : chooseGame(parseWindows(out));
      resolve(game && { hwnd: game.hwnd, minimized: game.minimized, name: await gameName(game) });
    });
  });
}

module.exports = { chooseGame, findGame, gameName, parseWindows };
