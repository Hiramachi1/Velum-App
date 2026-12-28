// O único sinal que a página recebe de que está no app: o frontend usa isso
// para liberar perfis de qualidade maiores e reagir ao atalho global.
const { contextBridge, ipcRenderer } = require('electron');

// Controle remoto (ver control.js): quem assiste controla este computador. Só no
// Windows, que é onde o inputctl.exe existe.
const control = {
  // Liga o inputctl. { ok, driver, players, fixed }
  start: () => ipcRenderer.invoke('velum:control-start'),
  // Pergunta, numa janela do app, se a pessoa pode usar teclado e mouse.
  allow: (id, name) => ipcRenderer.invoke('velum:control-allow', id, name),
  forget: (id) => ipcRenderer.send('velum:control-forget', id),
  stop: () => ipcRenderer.send('velum:control-stop'),
  // Uma ordem por chamada, por exemplo send('key', 17, 0, 1).
  send: (...order) => ipcRenderer.send('velum:control-send', order),
  // Quem está com algum controle agora, para a bandeja e o atalho de corte.
  report: (names) => ipcRenderer.send('velum:control-report', names),
  // Alguém pediu para jogar: avisa se a janela estiver escondida.
  asked: (name) => ipcRenderer.send('velum:control-ask', name),
  installDriver: () => ipcRenderer.invoke('velum:control-driver'),
  onEvent(fn) {
    const listener = (_e, event) => fn(event);
    ipcRenderer.on('velum:control-event', listener);
    return () => ipcRenderer.removeListener('velum:control-event', listener);
  },
};

contextBridge.exposeInMainWorld('velumDesktop', {
  platform: process.platform,
  systemAudio: process.platform === 'win32',
  ...(process.platform === 'win32' ? { control } : {}),
  // Do outro lado: esta página está mandando as teclas para outra pessoa, então
  // F5 e Ctrl+R são dela, e não um pedido para recarregar.
  setCapturing(on) {
    ipcRenderer.send('velum:capturing', !!on);
  },
  // Este app codifica vídeo em movimento na placa (a chave está no main.js). Num
  // app sem isto, a página contorna de outro jeito.
  hardwareMotion: true,
  // O jogo da Steam aberto agora: { name, minimized } ou null. share() faz o
  // próximo getDisplayMedia ir direto para ele, sem o seletor.
  game: {
    open: () => ipcRenderer.invoke('velum:game-open'),
    share: () => ipcRenderer.invoke('velum:game-share'),
  },
  // Picture-in-picture com mais de uma janela (ver pip.js). A página abre cada
  // uma com window.open e desenha o vídeo; por aqui ela diz o tamanho dele, move
  // a janela e fica sabendo quando a pessoa a fecha.
  pip: {
    fit: (name, width, height) => ipcRenderer.send('velum:pip', 'fit', name, width, height),
    grab: (name) => ipcRenderer.send('velum:pip', 'grab', name),
    drag: (name) => ipcRenderer.send('velum:pip', 'drag', name),
    back: (name) => ipcRenderer.send('velum:pip', 'back', name),
    onClosed(fn) {
      const listener = (_e, name) => fn(name);
      ipcRenderer.on('velum:pip-closed', listener);
      return () => ipcRenderer.removeListener('velum:pip-closed', listener);
    },
  },
  // Áudio por aplicativo: PCM float32 48 kHz estéreo intercalado, em pedaços
  // de ~20 ms, vindo do audiocap.exe pelo processo principal.
  appAudio: true,
  onAudio(onChunk, onEnd) {
    const chunk = (_e, data) => onChunk(data);
    const end = () => onEnd?.();
    ipcRenderer.on('velum:audio', chunk);
    ipcRenderer.on('velum:audio-end', end);
    return () => {
      ipcRenderer.removeListener('velum:audio', chunk);
      ipcRenderer.removeListener('velum:audio-end', end);
    };
  },
  stopAudio() {
    ipcRenderer.send('velum:audio-stop');
  },
  // A janela não tem moldura: minimizar, maximizar e fechar são botões do
  // header da página, e isto é o que eles acionam.
  windowControls: {
    minimize: () => ipcRenderer.send('velum:window', 'minimize'),
    toggleMaximize: () => ipcRenderer.send('velum:window', 'maximize'),
    close: () => ipcRenderer.send('velum:window', 'close'),
    onMaximized(fn) {
      const listener = (_e, maximized) => fn(maximized);
      ipcRenderer.on('velum:maximized', listener);
      ipcRenderer.send('velum:window', 'state');
      return () => ipcRenderer.removeListener('velum:maximized', listener);
    },
  },
  // O que se perde se a página recarregar ou fechar agora (null: nada ao
  // vivo). O processo principal usa no diálogo de confirmação.
  setLeaveWarning(text) {
    ipcRenderer.send('velum:leave-warning', typeof text === 'string' ? text : null);
  },
  // A página diz se a tela está sendo compartilhada: o app usa isso na
  // bandeja e para avisar, com a janela em segundo plano, que o atalho
  // global ligou ou desligou o compartilhamento.
  reportShare(on) {
    ipcRenderer.send('velum:share-state', !!on);
  },
  // Usado pela tela sem conexão (offline.html): carrega de novo o site.
  retry() {
    ipcRenderer.send('velum:retry');
  },
  onToggleShare(fn) {
    const listener = () => fn();
    ipcRenderer.on('velum:toggle-share', listener);
    return () => ipcRenderer.removeListener('velum:toggle-share', listener);
  },
});
