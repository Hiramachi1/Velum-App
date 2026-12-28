# Velum para Windows

O app desktop do [Velum](https://velum.hiramachi.dev), que compartilha a sua tela por
um link. Quem assiste não instala nada: abre o link no navegador.

**[Baixar a última versão](https://github.com/Hiramachi1/Velum-App/releases/latest)**
(o arquivo `Velum-Setup-….exe`)

Este repositório tem o código do app, para você ler antes de baixar.

## O que o app faz a mais que o navegador

- Compartilha o som do computador ou só o dos programas que você escolher.
- Passa o teclado, o mouse ou um controle para quem assiste, para jogar junto.
- Reconhece o jogo da Steam que está aberto e o compartilha com um clique.
- Abre vários vídeos da sala em picture-in-picture ao mesmo tempo, cada um na sua janela.
- Fica na bandeja, com um atalho para começar e parar de compartilhar
  (Ctrl+Shift+S).

## Onde olhar

| Arquivo | O que faz |
|---|---|
| `main.js` | A janela, a bandeja, os atalhos, o seletor de tela e a atualização |
| `game.js` | Descobre qual jogo da Steam está aberto, pela pasta do programa |
| `control.js` | O controle remoto: quem pode, o pedido de permissão e o corte |
| `pip.js` | As janelas de picture-in-picture: lugar, tamanho e arrastar |
| `preload.js` | Tudo o que o site consegue pedir ao app. O que não está aqui, ele não alcança |
| `native/inputctl.cpp` | Aplica o teclado, o mouse e os controles virtuais no Windows |
| `native/audiocap.cpp` | Captura o som dos programas escolhidos e lista as janelas abertas |
| `native/vigem/` | Biblioteca de terceiros dos controles virtuais (licença MIT) |

**O que não está aqui:** a interface. O app abre o site `velum.hiramachi.dev`, e o
código do site fica em outro repositório, que é privado. Por isso os limites ficam no
app, e não no site:

- teclado e mouse só são liberados depois de um "sim" numa janela do próprio app;
- só valem enquanto você compartilha, e só sobre a tela ou a janela escolhida;
- **Ctrl+Shift+X** corta tudo na hora;
- dentro do app só carregam páginas e scripts do Velum.

## O instalador vem deste código

O GitHub gera o instalador a partir destes arquivos, numa máquina dele, e assina de onde
ele saiu ([receita](.github/workflows/app.yml),
[execuções](https://github.com/Hiramachi1/Velum-App/actions)). Para conferir o arquivo
que você baixou, com o [GitHub CLI](https://cli.github.com):

```powershell
gh attestation verify Velum-Setup-1.3.0.exe --repo Hiramachi1/Velum-App
```

Sem ele, compare o SHA-256 da página da versão com o de
`Get-FileHash Velum-Setup-1.3.0.exe`.

## Com quem ele se comunica

- `velum.hiramachi.dev`: o site, e o servidor que apresenta uma pessoa à outra;
- um servidor STUN do Google, que diz a cada computador qual é o endereço dele na
  internet, como em qualquer chamada de vídeo no navegador;
- as pessoas da transmissão: vídeo, som e comandos vão direto de um computador para
  o outro;
- GitHub: procura versões novas do app e, só se você aceitar, baixa o driver
  [ViGEmBus](https://github.com/nefarius/ViGEmBus) dos controles virtuais.

## Ao instalar

O instalador ainda não tem assinatura digital, então o Windows pode avisar que não
reconhece o app. Se você baixou desta página, clique em **Mais informações** e em
**Executar assim mesmo**. Depois de instalado, o app se atualiza sozinho.

## Gerar você mesmo

Precisa de Node 20 ou mais novo e do Visual Studio Build Tools com C++.

```powershell
npm ci
npm run native
npm start
```

`npm run dist` gera o instalador em `release/`.
