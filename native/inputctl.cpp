// inputctl: aplica no Windows o que quem controla à distância fez no navegador.
//
//   inputctl <pid do Velum> [--dry]
//
// Lê uma ordem por linha em stdin e escreve um aviso por linha em stdout. Quando
// stdin fecha (o app saiu, travou ou cortou o controle), solta todas as teclas
// e botões, desliga os controles virtuais e termina. É isso que garante que uma
// tecla nunca fique presa.
//
// Ordens:
//   screen <x> <y> <l> <a>   o alvo é uma tela, em pixels físicos
//   window <hwnd>            o alvo é uma janela, e só ela recebe algo
//   none                     sem alvo: mouse e teclado ficam mudos
//   abs <x> <y>              posição no alvo, 0..65535 em cada eixo
//   rel <dx> <dy>            movimento relativo, para jogos
//   btn <0-4> <0|1>          esquerdo, meio, direito, voltar, avançar
//   wheel <x> <y>            120 por estalo
//   key <scan> <ext> <0|1>   tecla pela posição física
//   up                       solta teclas e botões
//   plug <s> | unplug <s>    liga ou desliga o controle virtual s (0..3)
//   pad <s> <botões> <lt> <rt> <lx> <ly> <rx> <ry>
//   probe                    procura o driver de novo (depois de instalar)
//
// Avisos:
//   driver ok|missing|error  o ViGEmBus, que cria os controles virtuais
//   ready                    já aceita ordens
//   pad <s> <jogador>        o jogo vê o controle s como jogador 1..4; repete se mudar
//   gone <s>                 o controle s não pôde ser ligado
//   busy <1,2,..|-> <1|->    jogadores ocupados por controles do próprio PC, e qual
//                            deles o Windows não deixa mudar de número
//   rumble <s> <grave> <agudo>
//   cursor <0|1>             se o cursor do Windows está visível
//   blocked admin|velum|focus
//
// Três coisas ele faz sozinho, para não depender de quem manda as ordens:
// não clica nem digita no próprio Velum (é lá que se dá e se tira o controle),
// não sai da janela quando só ela é compartilhada, e avisa quando o alvo é um
// programa de administrador, onde o Windows descarta tudo em silêncio.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <dwmapi.h>
#include <xinput.h>
#include <initguid.h>
#include <devpkey.h>
#include <cfgmgr32.h>
#include <atomic>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>

#include <ViGEm/Client.h>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "setupapi.lib")
#pragma comment(lib, "cfgmgr32.lib")

static bool dry = false;
static DWORD velumPid = 0;
static std::atomic<bool> quitting{false};

static void say(const char* fmt, ...) {
  static std::mutex m;
  std::lock_guard<std::mutex> lock(m);
  va_list args;
  va_start(args, fmt);
  vprintf(fmt, args);
  va_end(args);
  putchar('\n');
  fflush(stdout);
}

/* ---- alvo ---------------------------------------------------------------- */

enum class Target { None, Screen, Window };
static Target target = Target::None;
static RECT screenRect = {};
static HWND targetWindow = nullptr;

// O retângulo visível do alvo: é o que a captura mostra, sem a sombra.
static bool targetRect(RECT& r) {
  if (target == Target::Screen) { r = screenRect; return true; }
  if (target != Target::Window || !IsWindow(targetWindow) || IsIconic(targetWindow)) return false;
  if (SUCCEEDED(DwmGetWindowAttribute(targetWindow, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof r))) return true;
  return GetWindowRect(targetWindow, &r) != 0;
}

static DWORD pidOf(HWND h) {
  DWORD pid = 0;
  if (h) GetWindowThreadProcessId(h, &pid);
  return pid;
}

// A janela compartilhada, ou algo que ela abriu: diálogos, menus, listas.
static bool partOfTarget(HWND h) {
  if (!h) return false;
  if (GetAncestor(h, GA_ROOTOWNER) == GetAncestor(targetWindow, GA_ROOTOWNER)) return true;
  if (pidOf(h) != pidOf(targetWindow)) return false;
  const HWND root = GetAncestor(h, GA_ROOT);
  char cls[32] = {};
  GetClassNameA(root, cls, sizeof cls);
  return strcmp(cls, "#32768") == 0 || (GetWindowLongW(root, GWL_EXSTYLE) & WS_EX_TOOLWINDOW);
}

/* ---- programas de administrador ------------------------------------------- */

static DWORD integrityOf(HANDLE process) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return MAXDWORD;
  BYTE buf[128];
  DWORD len = 0;
  DWORD level = MAXDWORD;
  if (GetTokenInformation(token, TokenIntegrityLevel, buf, sizeof buf, &len)) {
    PSID sid = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(buf)->Label.Sid;
    level = *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1);
  }
  CloseHandle(token);
  return level;
}

// O SendInput não diz quando é ignorado por isso; a conta é feita à parte. Só
// serve para avisar: se for engano (um jogo que protege o próprio processo), a
// ordem segue e funciona.
static bool outOfReach(DWORD pid) {
  static DWORD lastPid = 0;
  static ULONGLONG at = 0;
  static bool last = false;
  if (!pid) return false;
  if (pid == lastPid && GetTickCount64() - at < 2000) return last;
  static const DWORD ours = integrityOf(GetCurrentProcess());
  HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  // Sem acesso nem para perguntar: só acontece com quem está acima de nós.
  const DWORD theirs = p ? integrityOf(p) : (GetLastError() == ERROR_ACCESS_DENIED ? MAXDWORD : 0);
  if (p) CloseHandle(p);
  lastPid = pid;
  at = GetTickCount64();
  last = theirs > ours;
  return last;
}

static void blocked(const char* why) {
  static ULONGLONG at = 0;
  static std::string last;
  const ULONGLONG now = GetTickCount64();
  if (last == why && now - at < 3000) return;
  last = why;
  at = now;
  say("blocked %s", why);
}

/* ---- pode? ----------------------------------------------------------------- */

// Traz a janela compartilhada para a frente sem precisar ter o foco, que o
// Windows não deixa outro programa tomar: o clique que vem a seguir a ativa.
static void raiseTarget() {
  const UINT flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
  SetWindowPos(targetWindow, HWND_TOPMOST, 0, 0, 0, 0, flags);
  SetWindowPos(targetWindow, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
}

// O último lugar para onde o mouse foi mandado. O Windows leva um instante para
// mover o cursor, e o clique vem logo atrás: perguntar a ele daria o lugar velho.
static POINT sentTo = {};
static ULONGLONG sentAt = 0;

static bool mayClick() {
  RECT r;
  if (!targetRect(r)) { blocked("focus"); return false; }
  if (dry) return true;
  POINT p = sentTo;
  if (GetTickCount64() - sentAt > 100) GetCursorPos(&p);
  HWND under = WindowFromPoint(p);
  if (target == Target::Window && !partOfTarget(under)) {
    if (!PtInRect(&r, p)) { blocked("focus"); return false; }
    raiseTarget();
    under = WindowFromPoint(p);
    if (!partOfTarget(under)) { blocked("focus"); return false; }
  }
  const DWORD pid = pidOf(under);
  if (pid == velumPid) { blocked("velum"); return false; }
  if (outOfReach(pid)) blocked("admin");
  return true;
}

static bool mayType() {
  RECT r;
  if (!targetRect(r)) { blocked("focus"); return false; }
  if (dry) return true;
  HWND front = GetForegroundWindow();
  if (target == Target::Window && !partOfTarget(front)) {
    // Só toma o foco do próprio Velum, onde o host acabou de dar o controle.
    // De outro programa não: ele pode estar digitando, e a frase dele iria
    // parar na janela que todo mundo está vendo.
    if (pidOf(front) == velumPid) {
      SetForegroundWindow(targetWindow);
      front = GetForegroundWindow();
    }
    if (!partOfTarget(front)) { blocked("focus"); return false; }
  }
  const DWORD pid = pidOf(front);
  if (pid == velumPid) { blocked("velum"); return false; }
  if (outOfReach(pid)) blocked("admin");
  return true;
}

/* ---- mouse e teclado --------------------------------------------------------- */

static std::set<int> heldKeys;  // scan | ext << 8
static std::set<int> heldButtons;

static void inject(INPUT* in, UINT n = 1) {
  if (!dry) SendInput(n, in, sizeof *in);
}

static bool absolute(INPUT& in, int px, int py);

static void moveAbs(int x, int y) {
  RECT r;
  if (!targetRect(r)) return blocked("focus");
  const int px = r.left + int(std::lround(double(x) * (r.right - r.left - 1) / 65535.0));
  const int py = r.top + int(std::lround(double(y) * (r.bottom - r.top - 1) / 65535.0));
  sentTo = {px, py};
  sentAt = GetTickCount64();
  if (dry) return say("dry abs %d %d", px, py);
  INPUT in;
  if (absolute(in, px, py)) inject(&in);
}

// Um pixel da área de trabalho na escala que o SendInput usa.
static bool absolute(INPUT& in, int px, int py) {
  const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
  const int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN), vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  if (vw <= 0 || vh <= 0) return false;
  in = {};
  in.type = INPUT_MOUSE;
  // Arredondado para cima: o Windows trunca na volta, e cairia um pixel antes.
  in.mi.dx = LONG(std::ceil((px - vx) * 65536.0 / vw));
  in.mi.dy = LONG(std::ceil((py - vy) * 65536.0 / vh));
  in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
  return true;
}

static void moveRel(int dx, int dy) {
  if (target == Target::None) return;
  sentAt = 0;
  if (dry) return say("dry rel %d %d", dx, dy);
  INPUT in = {};
  in.type = INPUT_MOUSE;
  in.mi.dx = dx;
  in.mi.dy = dy;
  in.mi.dwFlags = MOUSEEVENTF_MOVE;
  inject(&in);
}

static void button(int b, bool down) {
  // Soltar é sempre permitido, mas só do que foi apertado por aqui.
  if (down ? !mayClick() : !heldButtons.count(b)) return;
  static const DWORD DOWN[] = {MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_RIGHTDOWN,
                               MOUSEEVENTF_XDOWN, MOUSEEVENTF_XDOWN};
  static const DWORD UP[] = {MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTUP,
                             MOUSEEVENTF_XUP, MOUSEEVENTF_XUP};
  if (b < 0 || b > 4) return;
  if (down) heldButtons.insert(b);
  else heldButtons.erase(b);
  if (dry) return say("dry btn %d %d", b, down);
  // Posição e clique num pacote só: entre os dois, a mão do host no mouse dele
  // levaria o clique para outro lugar.
  INPUT both[2] = {};
  const bool placed = GetTickCount64() - sentAt < 100 && absolute(both[0], sentTo.x, sentTo.y);
  INPUT& in = both[1];
  in.type = INPUT_MOUSE;
  in.mi.dwFlags = down ? DOWN[b] : UP[b];
  if (b == 3) in.mi.mouseData = XBUTTON1;
  if (b == 4) in.mi.mouseData = XBUTTON2;
  // Com os botões trocados no Windows, o SendInput troca de novo: desfaz antes.
  if (b != 1 && b < 3 && GetSystemMetrics(SM_SWAPBUTTON)) {
    in.mi.dwFlags = down ? DOWN[2 - b] : UP[2 - b];
  }
  if (placed) inject(both, 2);
  else inject(&in);
}

static void wheel(int x, int y) {
  if ((!x && !y) || !mayClick()) return;
  if (dry) return say("dry wheel %d %d", x, y);
  INPUT in = {};
  in.type = INPUT_MOUSE;
  if (y) {
    in.mi.dwFlags = MOUSEEVENTF_WHEEL;
    in.mi.mouseData = DWORD(y);
    inject(&in);
  }
  if (x) {
    in.mi.dwFlags = MOUSEEVENTF_HWHEEL;
    in.mi.mouseData = DWORD(x);
    inject(&in);
  }
}

constexpr int EXT = 0x100;
static bool holding(int scan) { return heldKeys.count(scan) || heldKeys.count(scan | EXT); }

// Com uma janela só, os atalhos que levam para fora dela não passam.
static bool leavesWindow(int k) {
  if (k == (0x5b | EXT) || k == (0x5c | EXT)) return true;  // tecla Windows
  const bool tab = k == 0x0f, esc = k == 0x01;
  return (holding(0x38) && (tab || esc)) || (holding(0x1d) && esc);  // Alt+Tab, Alt+Esc, Ctrl+Esc
}

static void key(int scan, bool ext, bool down) {
  if (scan < 1 || scan > 0x7f) return;
  const int k = scan | (ext ? EXT : 0);
  if (down) {
    if (target == Target::Window && leavesWindow(k)) return;
    if (!mayType()) return;
    heldKeys.insert(k);
  } else if (!heldKeys.erase(k)) {
    return;
  }
  if (dry) return say("dry key %d %d %d", scan, ext, down);
  INPUT in = {};
  in.type = INPUT_KEYBOARD;
  in.ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
  if (scan == 0x45 && ext) {
    in.ki.wVk = VK_PAUSE;  // a única sem scan code de verdade (é E1 1D 45)
  } else {
    in.ki.wScan = WORD(scan);
    in.ki.dwFlags |= KEYEVENTF_SCANCODE | (ext ? KEYEVENTF_EXTENDEDKEY : 0);
  }
  inject(&in);
}

static void releaseAll() {
  for (const int k : std::set<int>(heldKeys)) key(k & 0xff, (k & EXT) != 0, false);
  for (const int b : std::set<int>(heldButtons)) button(b, false);
}

/* ---- controles virtuais --------------------------------------------------------- */

struct Pad {
  PVIGEM_TARGET handle = nullptr;
  std::thread plugging;  // ligar leva um tempo; os outros comandos não esperam
  std::atomic<bool> ready{false};
  std::atomic<bool> dead{false};     // o driver recusou; a vaga pode ser usada de novo
  std::atomic<bool> leaving{false};  // mandaram desligar enquanto ligava
  std::atomic<int> player{0};
  int slot = 0;
  int maybe = 0;  // o número que acabou de aparecer, ainda por confirmar
  int told = 0;  // o último que o Velum soube
  std::mutex m;  // want e o envio dele: a ordem chega de uma thread, o ligar de outra
  XUSB_REPORT want = {};
  XUSB_REPORT sent[4] = {};  // os últimos enviados, o mais novo primeiro
};

static PVIGEM_CLIENT vigem = nullptr;
static std::unique_ptr<Pad> pads[4];
static std::atomic<int> plugsPending{0};
// O que o driver avisa de cada controle, por fora do Pad: o aviso vem de uma
// thread dele, que pode chegar junto com o desligar.
static std::atomic<int> motors[4] = {0, 0, 0, 0};

static void connectDriver() {
  if (dry) return say("driver ok");
  if (vigem) return say("driver ok");
  PVIGEM_CLIENT client = vigem_alloc();
  const VIGEM_ERROR err = client ? vigem_connect(client) : VIGEM_ERROR_BUS_NOT_FOUND;
  if (VIGEM_SUCCESS(err)) {
    vigem = client;
    return say("driver ok");
  }
  if (client) vigem_free(client);
  fprintf(stderr, "inputctl: vigem_connect 0x%08x\n", unsigned(err));
  say(err == VIGEM_ERROR_BUS_NOT_FOUND ? "driver missing" : "driver error");
}

static VOID CALLBACK onNotice(PVIGEM_CLIENT, PVIGEM_TARGET, UCHAR large, UCHAR small_, UCHAR, LPVOID user) {
  const int s = int(reinterpret_cast<intptr_t>(user));
  const int both = large << 8 | small_;
  if (motors[s].exchange(both) != both && !quitting) say("rumble %d %d %d", s, large, small_);
}

// Cada controle virtual leva uma marca nos três últimos bits dos analógicos, uma
// folga de 0,02% que jogo nenhum nota. É por ela que se acha o controle do lado de
// cá, em numberPads. Chamar com o p.m na mão.
static void deliver(Pad& p, XUSB_REPORT r) {
  for (SHORT* axis : {&r.sThumbLX, &r.sThumbLY, &r.sThumbRX, &r.sThumbRY}) {
    *axis = SHORT((*axis & ~7) | (p.slot + 1));
  }
  for (int i = 3; i > 0; i--) p.sent[i] = p.sent[i - 1];
  p.sent[0] = r;
  vigem_target_x360_update(vigem, p.handle, r);
}

// Todo controle virtual nasce com os analógicos tortos, e o driver ignora um
// estado igual ao que ele supõe ter: "parado" não conserta. Mexer um ponto e
// voltar, sim.
static void settle(Pad& p) {
  std::lock_guard<std::mutex> lock(p.m);
  XUSB_REPORT r = p.want;
  r.sThumbLX ^= 8;
  deliver(p, r);
  deliver(p, p.want);
}

static void unplug(int s);

static void plug(int s) {
  if (s < 0 || s > 3) return;
  if (pads[s] && pads[s]->dead) unplug(s);
  if (pads[s]) return;
  auto pad = std::make_unique<Pad>();
  pad->slot = s;
  Pad* p = pad.get();
  pads[s] = std::move(pad);
  if (dry) {
    int n = 1;
    for (bool again = true; again;) {
      again = false;
      for (auto& o : pads) if (o && o->player == n) { n++; again = true; }
    }
    p->player = n;
    p->ready = true;
    return say("pad %d %d", s, n);
  }
  if (!vigem) { p->dead = true; say("gone %d", s); return; }
  plugsPending++;
  motors[s] = 0;
  p->plugging = std::thread([p] {
    p->handle = vigem_target_x360_alloc();
    if (!p->handle || !VIGEM_SUCCESS(vigem_target_add(vigem, p->handle))) {
      if (p->handle) vigem_target_free(p->handle);
      p->handle = nullptr;
      p->dead = true;
      plugsPending--;
      return say("gone %d", p->slot);
    }
    vigem_target_x360_register_notification(vigem, p->handle, onNotice,
                                            reinterpret_cast<LPVOID>(intptr_t(p->slot)));
    settle(*p);
    p->ready = true;  // daqui em diante o numberPads procura o número dele
    plugsPending--;
    // O jogo pode ter lido o estado torto antes do primeiro acerto.
    for (int i = 0; i < 15 && !quitting && !p->leaving; i++) { Sleep(20); settle(*p); }
  });
}

static void unplug(int s) {
  if (s < 0 || s > 3 || !pads[s]) return;
  Pad& p = *pads[s];
  p.leaving = true;
  if (p.plugging.joinable()) p.plugging.join();
  if (dry) say("dry unplug %d", s);
  if (p.handle) {
    vigem_target_x360_unregister_notification(p.handle);
    vigem_target_remove(vigem, p.handle);
    vigem_target_free(p.handle);
  }
  pads[s].reset();
}

static void drive(int s, const int* v) {
  if (s < 0 || s > 3 || !pads[s]) return;
  XUSB_REPORT r = {};
  r.wButtons = USHORT(v[0]);
  r.bLeftTrigger = BYTE(v[1]);
  r.bRightTrigger = BYTE(v[2]);
  r.sThumbLX = SHORT(v[3]);
  r.sThumbLY = SHORT(v[4]);
  r.sThumbRX = SHORT(v[5]);
  r.sThumbRY = SHORT(v[6]);
  if (dry) {
    return say("dry pad %d %d %d %d %d %d %d %d", s, r.wButtons, r.bLeftTrigger, r.bRightTrigger,
               r.sThumbLX, r.sThumbLY, r.sThumbRX, r.sThumbRY);
  }
  // Ainda ligando: fica guardado, e o settle entrega.
  Pad& p = *pads[s];
  std::lock_guard<std::mutex> lock(p.m);
  p.want = r;
  if (p.ready) deliver(p, r);
}

/* ---- quem o jogo vê em cada número -------------------------------------------------- */

static XINPUT_STATE seen[4];
static bool here[4] = {};

static void look(bool absentToo) {
  using GetState = DWORD(WINAPI*)(DWORD, XINPUT_STATE*);
  static const GetState getState = [] {
    HMODULE dll = LoadLibraryW(L"xinput1_4.dll");
    return dll ? reinterpret_cast<GetState>(GetProcAddress(dll, "XInputGetState")) : nullptr;
  }();
  for (DWORD i = 0; i < 4 && getState; i++) {
    if (here[i] || absentToo) here[i] = getState(i, &seen[i]) == ERROR_SUCCESS;
  }
}

static void tellNumber(Pad& p) {
  p.told = p.player;
  say("pad %d %d", p.slot, p.told);
}

// O número de cada controle virtual, perguntado do mesmo jeito que o jogo
// pergunta: lendo os quatro e vendo em qual está o que mandamos. O LED também diz um
// número, mas nem sempre o certo: o Windows 11 mostra como 1 o controle que
// considera parte do computador, e o LED dos outros continua com o número antigo.
// Responde se todos foram achados, e no mesmo lugar de antes.
static bool numberPads() {
  static_assert(sizeof(XUSB_REPORT) == sizeof(XINPUT_GAMEPAD), "mesmos campos, na mesma ordem");
  bool settled = true;
  for (auto& p : pads) {
    if (dry || !p || p->dead) continue;
    int at = 0;
    if (p->ready) {
      std::lock_guard<std::mutex> lock(p->m);
      for (int i = 0; i < 4 && !at; i++) {
        for (const XUSB_REPORT& r : p->sent) {
          if (here[i] && memcmp(&r, &seen[i].Gamepad, sizeof r) == 0) at = i + 1;
        }
      }
    }
    if (at && at == p->player) { p->maybe = 0; continue; }
    settled = false;
    // Duas leituras seguidas: no meio de uma troca o XInput responde misturado.
    if (at && at == p->maybe) {
      p->player = at;
      p->maybe = 0;
      if (!p->told) tellNumber(*p);
    } else {
      p->maybe = at;
    }
  }
  return settled;
}

/* ---- o que muda sozinho no PC ------------------------------------------------------ */

DEFINE_GUID(XUSB_INTERFACE, 0xEC87F1E3, 0xC13B, 0x4100, 0xB5, 0xF7, 0x8B, 0x84, 0xD5, 0x42, 0x60, 0xCB);
// O contêiner de tudo que o Windows considera parte do próprio computador.
DEFINE_GUID(THIS_COMPUTER, 0x00000000, 0x0000, 0x0000, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF);

static std::atomic<ULONGLONG> changedAt{0};
static DWORD CALLBACK onDevice(HCMNOTIFICATION, PVOID, CM_NOTIFY_ACTION, PCM_NOTIFY_EVENT_DATA, DWORD) {
  changedAt = GetTickCount64();
  return ERROR_SUCCESS;
}

// Se há um controle que o XInput do Windows 11 trata como embutido, igual ao de um
// portátil: ele é sempre o jogador 1. Acontece também com um receptor numa porta USB
// que a placa-mãe declara como interna. O XInput acende o LED de todos os outros, e
// o desse não; onde essa regra não existe, o LED dele acende como o de qualquer um.
static bool builtIn() {
  wchar_t list[4096] = {};
  if (CM_Get_Device_Interface_ListW(const_cast<GUID*>(&XUSB_INTERFACE), nullptr, list, ARRAYSIZE(list),
                                    CM_GET_DEVICE_INTERFACE_LIST_PRESENT) != CR_SUCCESS) return false;
  for (const wchar_t* path = list; *path; path += wcslen(path) + 1) {
    wchar_t id[MAX_DEVICE_ID_LEN] = {};
    DEVPROPTYPE type;
    ULONG size = sizeof id;
    DEVINST dev;
    GUID container = {};
    if (CM_Get_Device_Interface_PropertyW(path, &DEVPKEY_Device_InstanceId, &type,
                                          reinterpret_cast<BYTE*>(id), &size, 0) != CR_SUCCESS) continue;
    if (CM_Locate_DevNodeW(&dev, id, CM_LOCATE_DEVNODE_NORMAL) != CR_SUCCESS) continue;
    size = sizeof container;
    if (CM_Get_DevNode_PropertyW(dev, &DEVPKEY_Device_ContainerId, &type, reinterpret_cast<BYTE*>(&container),
                                 &size, 0) != CR_SUCCESS || !IsEqualGUID(container, THIS_COMPUTER)) continue;
    HANDLE h = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                           OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) continue;
    BYTE ask[3] = {1, 1, 0}, led[3] = {};
    DWORD n = 0;
    const BOOL ok = DeviceIoControl(h, 0x8000E008, ask, sizeof ask, led, sizeof led, &n, nullptr);
    CloseHandle(h);
    if (ok && (led[2] < 6 || led[2] > 9)) return true;
  }
  return false;
}

// Controles ligados no próprio computador também são jogadores. Se um deles empurrou
// um virtual para outro número, primeiro se diz quem chegou, e depois quem mudou.
static void reportBusy(bool force) {
  static std::string last, before;
  static ULONGLONG asked = 0;
  std::string list;
  for (int i = 0; i < 4; i++) {
    bool ours = false;
    for (auto& p : pads) if (p && p->player == i + 1) ours = true;
    if (ours || !here[i]) continue;
    if (!list.empty()) list += ',';
    list += std::to_string(i + 1);
  }
  if (list.empty()) list = "-";
  // Firme por duas voltas, porque um controle que acabou de ligar ainda se acomoda.
  const bool firm = list == before;
  before = list;
  if (!force && !firm) return;
  const ULONGLONG change = changedAt;
  if (force || change != asked || last.compare(0, last.find(' '), list) != 0) {
    asked = change;
    const std::string now = list + (list[0] == '1' && builtIn() ? " 1" : " -");
    if (now != last) say("busy %s", now.c_str());
    last = now;
  }
  for (auto& p : pads) if (p && p->told && p->told != p->player) tellNumber(*p);
}

static bool cursorVisible() {
  CURSORINFO ci = {sizeof ci};
  return !GetCursorInfo(&ci) || ci.flags != 0;
}

/* ---- laço ---------------------------------------------------------------------------- */

static std::mutex state;  // ordens de um lado, vigia do outro

static void obey(const std::string& line) {
  char op[16] = {};
  int v[8] = {};
  long long big = 0;
  const char* s = line.c_str();
  if (sscanf_s(s, "%15s", op, unsigned(sizeof op)) != 1) return;
  const int n = sscanf_s(s + strlen(op), "%d %d %d %d %d %d %d %d", &v[0], &v[1], &v[2], &v[3], &v[4],
                         &v[5], &v[6], &v[7]);
  const auto is = [&](const char* name, int args) { return strcmp(op, name) == 0 && n >= args; };

  if (is("abs", 2)) moveAbs(v[0], v[1]);
  else if (is("rel", 2)) moveRel(v[0], v[1]);
  else if (is("pad", 8)) drive(v[0], v + 1);
  else if (is("key", 3)) key(v[0], v[1] != 0, v[2] != 0);
  else if (is("btn", 2)) button(v[0], v[1] != 0);
  else if (is("wheel", 2)) wheel(v[0], v[1]);
  else if (strcmp(op, "up") == 0) releaseAll();
  else if (is("plug", 1)) plug(v[0]);
  else if (is("unplug", 1)) unplug(v[0]);
  else if (is("screen", 4)) {
    releaseAll();
    target = Target::Screen;
    screenRect = {v[0], v[1], v[0] + v[2], v[1] + v[3]};
  } else if (strcmp(op, "window") == 0 && sscanf_s(s, "%*s %lld", &big) == 1) {
    releaseAll();
    target = Target::Window;
    targetWindow = reinterpret_cast<HWND>(static_cast<intptr_t>(big));
  } else if (strcmp(op, "none") == 0) {
    releaseAll();
    target = Target::None;
  } else if (strcmp(op, "probe") == 0) {
    connectDriver();
  }
}

static void watch() {
  bool shown = true, seen = true;
  ULONGLONG since = GetTickCount64();
  for (int tick = 0; !quitting; tick++) {
    Sleep(50);
    // Só conta depois de firme: ao digitar, muito programa some com o cursor.
    const bool now = cursorVisible();
    if (now != seen) { seen = now; since = GetTickCount64(); }
    if (seen != shown && GetTickCount64() - since >= 250) {
      shown = seen;
      say("cursor %d", shown);
    }
    std::lock_guard<std::mutex> lock(state);
    // Perguntar por um controle ausente custa caro ao XInput: devagar basta, menos
    // quando algo acabou de ligar ou desligar.
    bool waiting = GetTickCount64() - changedAt < 2000;
    for (auto& p : pads) if (p && p->ready && !p->player) waiting = true;
    look(waiting || tick % 30 == 29);
    if (numberPads() && !plugsPending) reportBusy(false);
  }
}

int main(int argc, char** argv) {
  if (argc < 2) {
    fprintf(stderr, "uso: inputctl <pid do Velum> [--dry]\n");
    return 2;
  }
  velumPid = strtoul(argv[1], nullptr, 10);
  dry = argc > 2 && strcmp(argv[2], "--dry") == 0;
  // Sem isto o Windows entrega coordenadas já divididas pela escala da tela.
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

  CM_NOTIFY_FILTER filter = {sizeof filter};
  filter.FilterType = CM_NOTIFY_FILTER_TYPE_DEVICEINTERFACE;
  filter.u.DeviceInterface.ClassGuid = XUSB_INTERFACE;
  HCMNOTIFICATION notification = nullptr;
  CM_Register_Notification(&filter, nullptr, onDevice, &notification);

  connectDriver();
  look(true);
  reportBusy(true);
  say("ready");

  std::thread watcher(watch);
  std::string line;
  while (std::getline(std::cin, line)) {
    std::lock_guard<std::mutex> lock(state);
    obey(line);
  }

  quitting = true;
  if (notification) CM_Unregister_Notification(notification);
  watcher.join();
  releaseAll();
  for (int s = 0; s < 4; s++) unplug(s);
  if (vigem) {
    vigem_disconnect(vigem);
    vigem_free(vigem);
  }
  return 0;
}
