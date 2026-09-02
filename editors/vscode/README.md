# kostsen — 한국어 번역체 검사 (VSCode 확장)

한국어 문서의 영어 번역체 표현을 편집기에서 실시간으로 표시합니다.

- 마크다운·텍스트 파일을 열거나 수정하면 번역체 표현에 밑줄과 설명이 표시됩니다
- 명령 팔레트에서 **kostsen: 번역체 자동 수정**을 실행하면 안전한 규칙을 일괄 적용합니다
- 프로젝트의 `.kostsenrc.json`(프리셋·규칙 설정)을 자동으로 읽습니다
- 마크다운 코드 펜스 안은 검사하지 않습니다

## 설정

- `kostsen.preset` — 문서 종류 프리셋 (base | webzine | tech | report). 비워 두면 `.kostsenrc.json`을 따릅니다.
- `kostsen.languages` — 검사할 언어 ID 목록 (기본: markdown, plaintext)

## 빌드

```bash
npm run build   # kostsen 본체를 묶어 넣고 .vsix 생성
```

## 아이콘

아이콘 원본은 `icon.svg`(잎맥이 체크 표시인 나뭇잎 — 자연스러움 + 검사 통과)입니다.
VSCode는 확장 아이콘으로 SVG를 허용하지 않으므로, 수정 후에는 256×256 PNG로
변환해 `icon.png`를 갱신해야 합니다 (sharp, rsvg-convert 등 아무 변환 도구나 사용).
