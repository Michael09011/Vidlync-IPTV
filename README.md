# Vidlync IPTV

[![플랫폼](https://img.shields.io/badge/%ED%94%8C%EB%9E%AB%ED%8F%BC-macOS%20%7C%20Windows-blue)](#개발-및-빌드)
[![MIT 라이선스](https://img.shields.io/badge/License-MIT-blue)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Electron](https://img.shields.io/badge/Electron-26.6.10-9feaf9?logo=electron&logoColor=black)](https://www.electronjs.org/)
[![HLS.js](https://img.shields.io/badge/HLS.js-1.6.15-orange)](#내장-재생과-hevc)
[![mpv 지원](https://img.shields.io/badge/mpv-%EC%99%B8%EB%B6%80%20%EC%9E%AC%EC%83%9D-6B3FA0)](#내장-재생과-hevc)
[![VS Code](https://img.shields.io/badge/VS%20Code-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![GitHub Copilot](https://img.shields.io/badge/GitHub%20Copilot-181717?logo=githubcopilot&logoColor=white)](https://github.com/features/copilot)
[![릴리스](https://img.shields.io/badge/GitHub-%EB%A6%B4%EB%A6%AC%EC%8A%A4-brightgreen?logo=github)](https://github.com/Michael09011/Vidlync-IPTV/releases)
[![모바일 앱](https://img.shields.io/badge/GitHub-%EB%AA%A8%EB%B0%94%EC%9D%BC%20%EC%95%B1-blue?logo=github)](https://github.com/Michael09011/IPTV-Mobile-APP)
[![일본어 README](https://img.shields.io/badge/README-%E6%97%A5%E6%9C%AC%E8%AA%9E-blue)](README.ja.md)

Vidlync는 M3U와 JSON 재생목록을 불러와 채널을 검색하고 재생하는 Electron 기반 데스크톱 앱입니다. 내장 플레이어는 HLS.js를 사용하며, 필요에 따라 외부 mpv, VLC, IINA를 사용할 수 있습니다.

<p align="center">
  <img width="120" height="120" alt="Vidlync 앱 아이콘" src="build/icon.png" />
</p>

## 재생목록 추가

1. 상단의 **플레이리스트 추가**를 누릅니다.
2. 로컬 M3U·M3U8·JSON 파일을 선택하거나 원본 파일의 Raw URL을 입력합니다. 원격 파일의 형식은 URL 확장자와 관계없이 응답 본문으로 판단합니다.
3. 재생목록에서 **채널 보기**를 누르고 채널을 선택합니다.

| 입력 형식 | 동작 |
| --- | --- |
| M3U·M3U8 | 채널의 스트림 주소와 이름, 로고, 그룹, EPG ID를 불러옵니다. |
| 스트림 주소가 있는 JSON | 채널 배열의 `stream_url`과 `stream_type`을 사용합니다. `stream_type`이 `hls`이면 `.m3u8` 확장자가 없는 주소도 HLS로 처리합니다. 카테고리와 방송국 설명도 표시합니다. |
| 채널 메타데이터 JSON | 채널 별칭과 화질별 이름을 등록된 M3U 채널과 매칭합니다. 여러 스트림이 일치하면 대체 스트림을 선택할 수 있고, 일치하는 주소가 없으면 재생 불가로 표시합니다. |

가져오기 결과는 완료 알림에서 확인할 수 있습니다. 원격 재생목록은 수동 또는 설정한 주기에 따라 갱신할 수 있으며, 갱신에 실패하면 마지막으로 검증된 캐시를 사용합니다.

## 내장 재생과 HEVC

**내장 플레이어 우선** 모드에서는 원본 스트림을 먼저 내장 플레이어로 재생합니다. 코덱 호환성 오류가 발생하면, 브라우저가 HEVC의 `hvc1` 형식을 지원하는 경우 컨테이너를 바꿔 먼저 재생을 시도합니다. Apple Silicon에서는 필요할 때 FFmpeg와 VideoToolbox로 HEVC 영상을 H.264로 변환한 뒤 같은 내장 화면에서 재생합니다. 소프트웨어 영상 인코딩은 자동으로 사용하지 않습니다.

설정에서 **내장 플레이어 우선**, **외부 mpv 우선**, **HEVC 하드웨어 변환**을 선택할 수 있습니다. 하드웨어 변환이 실패하면 내장 플레이어에 오류를 표시합니다. mpv를 사용하려면 **외부 mpv 우선**을 직접 선택하세요.

- **Apple Silicon macOS**에서는 하드웨어 변환에 ARM64 `ffmpeg`와 `ffprobe`가 필요합니다. 외부 mpv를 함께 사용하려면 Homebrew에서 `brew install ffmpeg mpv`로 설치할 수 있습니다.
- **Windows**에서는 GPU·드라이버와 Electron의 코덱 지원에 따라 HEVC 직접 재생 여부가 달라집니다. 현재 Windows용 하드웨어 변환은 구현되어 있지 않습니다. 외부 재생을 쓰려면 [mpv](https://mpv.io/)를 설치하고 `mpv.exe`를 시스템에서 찾을 수 있도록 PATH에 추가합니다.
- FFmpeg, FFprobe, mpv 실행 파일은 앱 패키지에 포함되지 않습니다.

Apple Silicon 검증 환경에서 TBS의 H.264 방송은 직접 재생됐고, NTV HD·TV Osaka·TBS News는 하드웨어 변환 후 내장 플레이어에서 재생됐습니다. Windows 빌드와 실방송 재생은 별도로 검증해야 합니다.

## 채널 관리

- **검색 및 분류**에서 채널명, 그룹, EPG ID, 방송국 설명 등으로 검색하고 카테고리로 필터링할 수 있습니다.
- **즐겨찾기**는 채널 옆 별 버튼으로 등록합니다. 목록을 JSON으로 내보내거나 파일에서 불러올 수 있습니다.
- **EPG**는 설정에서 켜고 재생목록별로 XMLTV 주소를 등록합니다. 채널의 EPG ID가 일치할 때 현재 방송 정보를 표시합니다.
- **재생목록 백업**은 설정에서 관리할 수 있습니다. 현재 패키지는 첫 실행 시 기존 재생목록을 초기화하지 않습니다.

## 개발 및 빌드

저장소에서 잠금 파일에 기록된 의존성을 설치한 뒤 실행합니다.

```bash
npm ci
npm start
```

| 대상 | 명령 | 산출물 |
| --- | --- | --- |
| macOS | `npm run dist:mac` | 기본 설정은 유니버설 DMG |
| Windows | `npm run dist:win` | NSIS 설치 파일, 포터블 EXE |

기본 산출물 폴더는 `dist/`입니다. [macOS 빌드 가이드](BUILD_GUIDE.md) · [Windows 빌드 가이드](BUILD_WINDOWS.md)

회귀 테스트 실행 명령입니다. 실제 JSON 샘플을 함께 검증하려면 `TV_JSON`과 `CHANNELS_JSON` 환경 변수에 각 파일의 경로를 지정합니다.

```bash
node --test test/playlist-ipc.test.cjs test/playlists.test.mjs
```

## 프로젝트 구조

| 폴더 | 역할 |
| --- | --- |
| `app/` | 화면, 재생목록 파서, HLS 재생 및 전환 |
| `src/` | Electron 메인 프로세스, 파일·네트워크 처리, FFmpeg·mpv 실행 |
| `test/` | 가져오기, 메타데이터 매칭, 원격 갱신 및 캐시 회귀 테스트 |

[라이선스 전문](LICENSE)
