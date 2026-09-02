---
name: kostsen
description: 한국어 문서(웹진, 기술 문서, 보고서 등)를 작성하거나 수정한 뒤 영어 번역체 표현을 검사하고 자연스러운 한국어로 고칠 때 사용. 한국어 글쓰기, 번역체 제거, 문체 통일 요청 시 호출.
---

# kostsen — 한국어 번역체 검사·교정

한국어 문서를 생성하거나 수정한 직후, 발행 전에 이 절차를 실행한다.

## 절차

0. kostsen이 설치되어 있는지 확인한다. 아래 명령이 "command not found"나
   패키지 다운로드 시도로 이어지면 먼저 설치한다:

   ```bash
   npm install -D kostsen   # 또는 전역: npm install -g kostsen
   ```

1. 검사 실행 (프로젝트에 `.kostsenrc.json`이 있으면 자동 적용됨):

   ```bash
   npx kostsen check --format json <파일>
   ```

   문서 종류가 명확하면 `--preset webzine|tech|report`를 지정한다.

2. 종료 코드가 1이면 기계적 수정을 먼저 적용한다:

   ```bash
   npx kostsen check --fix <파일>
   ```

3. 남은 발견 항목(JSON의 `results[].findings`)을 하나씩 읽고, 해당 위치의 문장을
   문맥에 맞는 자연스러운 한국어로 재작성한다. `suggestion`은 참고용 대안이며
   그대로 치환하지 말고 문장 전체가 자연스럽도록 고친다.

   - `double-passive`(이중 피동), `require` 등 오류 수준은 반드시 고친다.
   - `warning`은 특별한 이유가 없으면 고친다.
   - `info`는 문맥상 자연스러우면 유지해도 된다 (예: 시(詩)의 '당신').
   - `style-consistency`는 문서 전체를 다수 문체로 통일한다.

4. 다시 1을 실행해 종료 코드 0이 될 때까지 반복한다.

## 주의

- 마크다운 코드 펜스 안은 kostsen이 검사하지 않는다. 코드 예제 속 문자열은 고치지 말 것.
- 수정은 표현만 바꾸고 의미와 사실 관계는 유지할 것.
