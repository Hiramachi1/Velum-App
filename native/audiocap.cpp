// audiocap: captura o áudio de um processo (e dos filhos) ou de tudo menos um
// processo, usando o loopback por processo do WASAPI (Windows 10 2004+).
//
//   audiocap window <hwnd>       som do programa dono da janela
//   audiocap include <pid>       som desse processo
//   audiocap exclude <pid>       som de tudo, menos esse processo
//   audiocap mix <pid,pid,...>   som de cada app com áudio, menos os listados
//   audiocap list                lista os apps com sessão de áudio
//   audiocap windows             lista as janelas abertas
//
// Os quatro primeiros escrevem em stdout PCM float32, 48 kHz, estéreo,
// intercalado, e terminam quando stdout fecha (o app matou o pipe) ou em erro,
// com código de saída != 0.
//
// "list" escreve uma linha por app, "<pid>\t<caminho do .exe>" em UTF-8, e
// sai. Um app é a raiz da árvore de processos de mesmo executável: as abas do
// Chrome tocam num chrome.exe filho, mas o app é o chrome.exe de cima.
//
// "windows" não tem a ver com som: diz de qual programa é cada janela, para o app
// achar a do jogo (desktop/game.js). Uma linha por janela, em UTF-8:
// "<hwnd>\t<largura>\t<altura>\t<1 se minimizada>\t<caminho do .exe>".
//
// "mix" existe porque o Windows só exclui UMA árvore por captura: para "tudo
// menos o Spotify e o Discord", abre uma captura "só este app" para cada um
// dos outros e soma. Quem começar a tocar depois entra na próxima varredura.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <tlhelp32.h>
#include <wrl/implements.h>
#include <io.h>
#include <fcntl.h>
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#pragma comment(lib, "mmdevapi.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "user32.lib")

using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::ComPtr;
using Microsoft::WRL::FtmBase;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;

constexpr UINT32 RATE = 48000;
constexpr UINT32 CHANNELS = 2;

class Activation : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase,
                                       IActivateAudioInterfaceCompletionHandler> {
 public:
  HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  HRESULT result = E_FAIL;
  ComPtr<IAudioClient> client;

  STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* op) override {
    ComPtr<IUnknown> unk;
    HRESULT hr = op->GetActivateResult(&result, &unk);
    if (SUCCEEDED(hr) && SUCCEEDED(result)) unk.As(&client);
    else if (SUCCEEDED(result)) result = hr;
    SetEvent(done);
    return S_OK;
  }
};

static int fail(const char* what, HRESULT hr) {
  fprintf(stderr, "audiocap: %s (0x%08lx)\n", what, (unsigned long)hr);
  return 1;
}

// O loopback por processo não tem formato próprio: quem pede escolhe, e o
// Windows converte. Float 48 kHz estéreo é o que o WebRTC/Opus consome.
static WAVEFORMATEX format() {
  WAVEFORMATEX fmt = {};
  fmt.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
  fmt.nChannels = CHANNELS;
  fmt.nSamplesPerSec = RATE;
  fmt.wBitsPerSample = 32;
  fmt.nBlockAlign = fmt.nChannels * fmt.wBitsPerSample / 8;
  fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
  return fmt;
}

// Abre e inicia uma captura de loopback por processo. Com evento, ele dispara
// a cada pacote; sem, quem chama consulta GetNextPacketSize no seu ritmo.
static HRESULT openLoopback(DWORD pid, bool exclude, HANDLE event, ComPtr<IAudioClient>& client,
                            ComPtr<IAudioCaptureClient>& capture, const char** step) {
  AUDIOCLIENT_ACTIVATION_PARAMS params = {};
  params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  params.ProcessLoopbackParams.TargetProcessId = pid;
  params.ProcessLoopbackParams.ProcessLoopbackMode =
      exclude ? PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
              : PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

  PROPVARIANT prop = {};
  prop.vt = VT_BLOB;
  prop.blob.cbSize = sizeof(params);
  prop.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

  auto handler = Microsoft::WRL::Make<Activation>();
  ComPtr<IActivateAudioInterfaceAsyncOperation> op;
  *step = "ActivateAudioInterfaceAsync";
  HRESULT hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
                                           __uuidof(IAudioClient), &prop, handler.Get(), &op);
  if (FAILED(hr)) return hr;
  WaitForSingleObject(handler->done, INFINITE);
  *step = "ativacao";
  if (FAILED(handler->result)) return handler->result;
  client = handler->client;

  WAVEFORMATEX fmt = format();
  DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
  if (event) flags |= AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
  *step = "Initialize";
  hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 200000, 0, &fmt, nullptr);
  if (FAILED(hr)) return hr;
  if (event) client->SetEventHandle(event);
  *step = "GetService";
  hr = client->GetService(IID_PPV_ARGS(&capture));
  if (FAILED(hr)) return hr;
  *step = "Start";
  return client->Start();
}

/* ---- processos e sessões ------------------------------------------------- */

struct Proc {
  DWORD parent;
  std::wstring exe;
};

static std::unordered_map<DWORD, Proc> processes() {
  std::unordered_map<DWORD, Proc> map;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return map;
  PROCESSENTRY32W e = {};
  e.dwSize = sizeof(e);
  for (BOOL ok = Process32FirstW(snap, &e); ok; ok = Process32NextW(snap, &e)) {
    map[e.th32ProcessID] = {e.th32ParentProcessID, e.szExeFile};
  }
  CloseHandle(snap);
  return map;
}

// Sobe enquanto o pai for o mesmo executável: o app é o de cima.
static DWORD rootOf(DWORD pid, const std::unordered_map<DWORD, Proc>& procs) {
  DWORD cur = pid;
  for (int hops = 0; hops < 64; hops++) {  // pids reaproveitados podem formar ciclo
    auto me = procs.find(cur);
    if (me == procs.end()) break;
    auto up = procs.find(me->second.parent);
    if (up == procs.end() || up->first == cur) break;
    if (_wcsicmp(up->second.exe.c_str(), me->second.exe.c_str()) != 0) break;
    cur = up->first;
  }
  return cur;
}

// Pids de quem tem sessão de áudio em alguma saída ativa (o som do sistema,
// que não é de processo nenhum, fica de fora).
static std::vector<DWORD> sessionPids() {
  std::vector<DWORD> pids;
  ComPtr<IMMDeviceEnumerator> devices;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                              IID_PPV_ARGS(&devices)))) {
    return pids;
  }
  ComPtr<IMMDeviceCollection> outputs;
  if (FAILED(devices->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &outputs))) return pids;
  UINT count = 0;
  outputs->GetCount(&count);
  for (UINT i = 0; i < count; i++) {
    ComPtr<IMMDevice> device;
    ComPtr<IAudioSessionManager2> manager;
    ComPtr<IAudioSessionEnumerator> sessions;
    if (FAILED(outputs->Item(i, &device))) continue;
    if (FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
                                reinterpret_cast<void**>(manager.GetAddressOf())))) {
      continue;
    }
    if (FAILED(manager->GetSessionEnumerator(&sessions))) continue;
    int n = 0;
    sessions->GetCount(&n);
    for (int j = 0; j < n; j++) {
      ComPtr<IAudioSessionControl> control;
      ComPtr<IAudioSessionControl2> control2;
      if (FAILED(sessions->GetSession(j, &control)) || FAILED(control.As(&control2))) continue;
      if (control2->IsSystemSoundsSession() == S_OK) continue;
      DWORD pid = 0;
      if (SUCCEEDED(control2->GetProcessId(&pid)) && pid) pids.push_back(pid);
    }
  }
  return pids;
}

static std::unordered_set<DWORD> audioRoots() {
  const auto procs = processes();
  std::unordered_set<DWORD> roots;
  for (DWORD pid : sessionPids()) roots.insert(rootOf(pid, procs));
  return roots;
}

// O caminho do .exe em UTF-8, vazio se o Windows não deixar ver.
static std::string exePath(DWORD pid) {
  HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!h) return {};
  wchar_t path[MAX_PATH * 2];
  DWORD len = ARRAYSIZE(path);
  const BOOL ok = QueryFullProcessImageNameW(h, 0, path, &len);
  CloseHandle(h);
  if (!ok) return {};
  char utf8[MAX_PATH * 6];
  const int n = WideCharToMultiByte(CP_UTF8, 0, path, int(len), utf8, sizeof(utf8), nullptr, nullptr);
  return n > 0 ? std::string(utf8, size_t(n)) : std::string();
}

static int listApps() {
  for (DWORD pid : audioRoots()) {
    const std::string exe = exePath(pid);
    if (!exe.empty()) printf("%lu\t%s\n", (unsigned long)pid, exe.c_str());
  }
  fflush(stdout);
  return 0;
}

// As mesmas que o seletor mostraria: visíveis, com título e sem dona. As
// minimizadas entram marcadas, porque não dá para capturá-las e o app avisa.
// Console fica de fora: o Windows diz que ele é do programa que o abriu, e jogo
// com mods (BepInEx) abre um antes da própria janela.
static BOOL CALLBACK printWindow(HWND hwnd, LPARAM) {
  if (!IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER) || !GetWindowTextLengthW(hwnd)) return TRUE;
  wchar_t cls[64];
  if (GetClassNameW(hwnd, cls, ARRAYSIZE(cls)) && wcscmp(cls, L"ConsoleWindowClass") == 0) return TRUE;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  const std::string exe = pid ? exePath(pid) : std::string();
  if (exe.empty()) return TRUE;
  RECT r{};
  GetWindowRect(hwnd, &r);
  printf("%llu\t%ld\t%ld\t%d\t%s\n", (unsigned long long)reinterpret_cast<uintptr_t>(hwnd),
         r.right - r.left, r.bottom - r.top, IsIconic(hwnd) ? 1 : 0, exe.c_str());
  return TRUE;
}

static int listWindows() {
  EnumWindows(printWindow, 0);
  fflush(stdout);
  return 0;
}

/* ---- mix ----------------------------------------------------------------- */

// Cada app chega no seu próprio ritmo e só manda pacote quando toca. A saída
// anda no relógio: a cada volta escreve o que o tempo pede, somando o que
// cada fila tiver. Uma fila só entra depois de juntar uma folga (PRIME), para
// um pacote atrasado não virar estalo, e é aparada se acumular demais (MAX),
// para o atraso não crescer com a deriva entre relógios.
struct Source {
  ComPtr<IAudioClient> client;
  ComPtr<IAudioCaptureClient> capture;
  std::vector<float> queue;
  bool primed = false;
};

constexpr size_t PRIME = RATE * CHANNELS * 30 / 1000;  // 30 ms
constexpr size_t MAX = RATE * CHANNELS * 150 / 1000;   // 150 ms
constexpr size_t KEEP = RATE * CHANNELS * 50 / 1000;   // aparar até 50 ms

static int mix(const char* list) {
  std::unordered_set<DWORD> excluded;
  for (const char* p = list; *p;) {
    char* end = nullptr;
    const unsigned long pid = strtoul(p, &end, 10);
    if (end == p) break;
    if (pid) excluded.insert(DWORD(pid));
    p = *end == ',' ? end + 1 : end;
  }

  std::vector<std::unique_ptr<Source>> sources;
  std::unordered_set<DWORD> tried;
  auto scan = [&] {
    for (DWORD root : audioRoots()) {
      if (excluded.count(root) || !tried.insert(root).second) continue;
      auto s = std::make_unique<Source>();
      const char* step = "";
      const HRESULT hr = openLoopback(root, false, nullptr, s->client, s->capture, &step);
      if (FAILED(hr)) {
        fprintf(stderr, "audiocap: app %lu ignorado em %s (0x%08lx)\n", (unsigned long)root, step,
                (unsigned long)hr);
        continue;
      }
      sources.push_back(std::move(s));
    }
  };
  scan();

  LARGE_INTEGER freq, start, now;
  QueryPerformanceFrequency(&freq);
  QueryPerformanceCounter(&start);
  LONGLONG lastScan = start.QuadPart;
  unsigned long long written = 0;  // quadros já escritos
  std::vector<float> out;

  for (;;) {
    Sleep(10);
    QueryPerformanceCounter(&now);
    if (now.QuadPart - lastScan > freq.QuadPart * 2) {
      lastScan = now.QuadPart;
      scan();
    }

    for (auto& s : sources) {
      UINT32 packet = 0;
      while (SUCCEEDED(s->capture->GetNextPacketSize(&packet)) && packet > 0) {
        BYTE* data = nullptr;
        UINT32 frames = 0;
        DWORD flags = 0;
        if (FAILED(s->capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr))) break;
        const size_t samples = size_t(frames) * CHANNELS;
        if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
          s->queue.insert(s->queue.end(), samples, 0.0f);
        } else {
          const float* f = reinterpret_cast<const float*>(data);
          s->queue.insert(s->queue.end(), f, f + samples);
        }
        s->capture->ReleaseBuffer(frames);
      }
      if (s->queue.size() > MAX) s->queue.erase(s->queue.begin(), s->queue.end() - KEEP);
      if (!s->primed && s->queue.size() >= PRIME) s->primed = true;
    }

    const unsigned long long due =
        (unsigned long long)((now.QuadPart - start.QuadPart) * RATE / freq.QuadPart);
    if (due <= written) continue;
    const size_t frames = size_t(due - written);
    out.assign(frames * CHANNELS, 0.0f);
    for (auto& s : sources) {
      if (!s->primed) continue;
      const size_t take = std::min(out.size(), s->queue.size());
      for (size_t i = 0; i < take; i++) out[i] += s->queue[i];
      s->queue.erase(s->queue.begin(), s->queue.begin() + take);
      if (s->queue.empty()) s->primed = false;  // esvaziou: junta folga de novo
    }
    // Vários apps somados podem passar de 1.0; o codificador corta feio.
    for (float& v : out) v = std::clamp(v, -1.0f, 1.0f);
    written = due;
    const size_t bytes = out.size() * sizeof(float);
    if (fwrite(out.data(), 1, bytes, stdout) != bytes || fflush(stdout) != 0) return 0;
  }
}

/* ---- uma captura só ------------------------------------------------------ */

static int single(DWORD pid, bool exclude) {
  HANDLE ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  ComPtr<IAudioClient> client;
  ComPtr<IAudioCaptureClient> capture;
  const char* step = "";
  const HRESULT hr = openLoopback(pid, exclude, ready, client, capture, &step);
  if (FAILED(hr)) return fail(step, hr);

  const UINT32 block = CHANNELS * sizeof(float);
  std::vector<float> silence;
  for (;;) {
    // O evento só dispara quando há som; o timeout mantém o laço vivo para
    // notar que o app fechou o pipe mesmo em silêncio.
    WaitForSingleObject(ready, 200);
    UINT32 packet = 0;
    while (SUCCEEDED(capture->GetNextPacketSize(&packet)) && packet > 0) {
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      const HRESULT got = capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
      if (FAILED(got)) return fail("GetBuffer", got);
      const size_t bytes = size_t(frames) * block;
      const void* out = data;
      if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
        silence.assign(size_t(frames) * CHANNELS, 0.0f);
        out = silence.data();
      }
      const bool ok = fwrite(out, 1, bytes, stdout) == bytes;
      capture->ReleaseBuffer(frames);
      if (!ok) return 0;
    }
    if (fflush(stdout) != 0) return 0;
  }
}

int main(int argc, char** argv) {
  const char* mode = argc > 1 ? argv[1] : "";
  const bool isList = strcmp(mode, "list") == 0;
  const bool isWindows = strcmp(mode, "windows") == 0;
  if (argc != (isList || isWindows ? 2 : 3)) {
    fprintf(stderr, "uso: audiocap window|include|exclude <id> | mix <pid,...> | list | windows\n");
    return 2;
  }
  _setmode(_fileno(stdout), _O_BINARY);
  if (isWindows) return listWindows();

  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hr)) return fail("CoInitializeEx", hr);

  if (isList) return listApps();
  if (strcmp(mode, "mix") == 0) return mix(argv[2]);

  DWORD pid = 0;
  if (strcmp(mode, "window") == 0) {
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(_strtoui64(argv[2], nullptr, 10)));
    GetWindowThreadProcessId(hwnd, &pid);
  } else {
    pid = strtoul(argv[2], nullptr, 10);
  }
  if (!pid) return fail("processo nao encontrado", E_INVALIDARG);
  return single(pid, strcmp(mode, "exclude") == 0);
}
