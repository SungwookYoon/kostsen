# kostsen

kostsen은 한국어 문서의 영어 번역투, 일본어투, AI 상투 문형, 문체 혼용을 규칙 기반으로
알려 주는 린터입니다. 현재 표현 규칙 74개와 문서 단위 문체 일관성 규칙 1개, 총 75개를
제공합니다.

> kostsen은 AI 생성 여부, 맞춤법, 사실성, 법규 준수를 판정하지 않습니다. 자동 수정은
> 안전하다고 분류한 일부 표현만 바꾸는 제안이므로, 결과를 사람이 검토하고 다시 검사해야 합니다.

## 어떤 방식이 맞나요?

| 방식 | 대상과 범위 | 상태 |
| --- | --- | --- |
| 로컬 CLI·ESM 라이브러리 | 파일·표준 입력·CI에서 기본 규칙과 프리셋을 쓰는 개인/프로젝트 | MIT 라이선스, 무료, Node.js 18 이상 |
| 로컬 stdio MCP | 로컬 명령을 실행할 수 있는 AI 클라이언트 | MIT 라이선스, 무료, Node.js 18 이상 |
| Hosted MCP 파일럿 | 팀별 문체 정책·용어·사용량 한도를 검증할 초대받은 팀 | 별도 Node.js 20 이상 서버, 수동 계약·청구, 공개 SaaS 아님 |

로컬 CLI와 stdio MCP는 계속 무료입니다. Hosted MCP는 npm 패키지를 설치하면 생기는
서비스가 아니라, 소스 저장소의 별도 운영 앱으로 준비한 저용량 초대 전용 파일럿입니다.

## 빠른 시작: 로컬 CLI

Node.js 18 이상이 필요합니다.

전역으로 설치합니다.

~~~sh
npm install -g kostsen
kostsen check webzine.md
kostsen check --preset tech 문서.md
kostsen check --format json 문서.md
kostsen rules
kostsen presets
~~~

프로젝트 의존성으로 설치하려면 다음처럼 실행합니다.

~~~sh
npm install --save-dev kostsen
npx kostsen check 문서.md
npx kostsen init --preset tech --skill
~~~

주요 명령은 다음과 같습니다.

~~~sh
kostsen check webzine.md              # 검사. kostsen 문서.md처럼 check 생략 가능
kostsen check --fix draft.md          # 안전한 자동 수정 후 같은 파일에 저장
kostsen check --preset tech 문서.md   # 문서 유형 프리셋 적용
kostsen init --preset tech --skill    # .kostsenrc.json과 Claude Code 스킬 설치
cat article.txt | kostsen check       # 표준 입력 검사
cat article.txt | kostsen check --fix # 수정문을 표준 출력으로 전달
kostsen check --format json 문서.md   # 자동화용 JSON
~~~

파일 이름과 함께 쓴 --fix는 원본 파일을 제자리에서 덮어쓰며 백업을 만들지 않습니다.
버전 관리 또는 별도 백업을 먼저 만들고, 수정 뒤 다시 검사하세요. 표준 입력에서
--fix와 --format json을 함께 쓰면 수정문은 결과의 results[0].fixedText에 들어갑니다.

### 종료 코드

| 코드 | 뜻 |
| --- | --- |
| 0 | 오류·경고가 없음. 참고(info)만 발견한 경우도 포함 |
| 1 | 오류 또는 경고 발견 |
| 2 | 사용법, 설정, 파일 읽기 오류 |

이 규약 덕분에 CI나 문서 생성 파이프라인에서 오류·경고를 품질 게이트로 쓸 수 있습니다.
다만 통과는 문서의 사실성이나 발행 적합성을 보증하지 않습니다.

## 설정과 문서 유형 프리셋

프리셋은 표현의 절대적 옳고 그름이 아니라 장르별 오탐 위험을 조정하는 출발점입니다.
실제 팀 문서에 적용하기 전에는 자체 코퍼스로 결과를 검토하세요.

| 프리셋 | 용도 | 주요 조정 |
| --- | --- | --- |
| base | 공통 기본값 | 모든 기본 심각도 사용 |
| tech | 기술 문서 | 기술 관용 표현 일부 완화 |
| webzine | 웹진·잡지 | 서사 관습 일부 허용, AI 상투 문형 일부 격상 |
| report | 기업·기술 보고서 | 문체 통일과 일부 상투 문형 격상 |
| official | 공문서 | 일본어투 법률 문어 격상, 서식 관습 일부 허용 |
| literary | 에세이·소설 | 서사·수사 장치 완화, 인용문 마스킹 |
| academic | 학술논문·학회지 | 객관화·헤징 일부 완화, 문체 통일 격상 |
| news | 언론 기사 | 보도 관습 일부 허용, 문체 통일·대명사 일부 격상 |

문체 일관성 규칙은 base·tech에서는 경고, webzine에서는 참고, report·academic·news에서는
오류로 활성화됩니다. official과 literary에서는 비활성화됩니다. 인용문 안 문체를
제외하는 동작은 literary 프리셋의 기본값입니다.

프로젝트 루트에 .kostsenrc.json을 두면 CLI가 현재 작업 디렉터리에서 위로 탐색해
설정을 적용합니다.

~~~json
{
  "preset": "tech",
  "rules": {
    "successfully": "off",
    "you": "error"
  },
  "options": {
    "maskQuotes": false,
    "ignoreCodeBlocks": true,
    "allowInlineDisables": true
  }
}
~~~

우선순위는 규칙 기본값, 프리셋, 설정 파일의 rules 순서입니다. --preset은 설정 파일의
preset보다 우선합니다. 다른 프로젝트의 파일을 검사할 때는 우연히 상위 디렉터리 설정을
읽지 않도록 --config 경로를 명시하세요.

로컬 CLI의 기본값은 마크다운 코드 펜스와 다음 inline 지시어를 검사·수정에서 제외합니다.
options로 이 동작을 바꿀 수 있습니다.

~~~markdown
"되어지다"는 나쁜 표현의 예다. <!-- kostsen-disable-line -->

<!-- kostsen-disable-next-line -->
다음 줄 하나만 제외할 때는 이렇게.
~~~

이 예외는 로컬 기본 동작입니다. Hosted MCP의 팀 정책 게이트는 기본적으로 코드 펜스,
인용문, inline 지시어로 팀 정책을 우회할 수 없게 설정됩니다.

## AI 에이전트와 로컬 MCP

프로젝트 지침에 다음 원칙을 넣으면, 해당 AI 에이전트가 지침을 따르는 작업 흐름에서
문서를 작성한 뒤 kostsen 검사를 수행하도록 안내할 수 있습니다.

~~~text
한국어 문서를 작성하거나 수정한 뒤에는 kostsen check <파일>을 실행해서
번역체 표현을 확인하고, 발견되면 문맥을 검토해 자연스러운 한국어로 고칠 것.
~~~

Claude Code용 스킬은 패키지에 포함되어 있습니다. 스킬을 지원하는 환경에서 설치하면
검사·수정·재검사 절차를 사용할 수 있습니다.

~~~sh
npm install kostsen
npx kostsen init --preset tech --skill
~~~

스킬 원본은 [GitHub의 skills/kostsen/SKILL.md](https://github.com/SungwookYoon/kostsen/blob/main/skills/kostsen/SKILL.md)에서
볼 수 있습니다. 스킬이 설치됐다고 모든 AI 클라이언트가 자동으로 실행하는 것은 아니며,
클라이언트의 지침·권한·도구 설정이 별도로 필요합니다.

로컬 stdio MCP 명령 kostsen-mcp는 세 도구를 제공합니다.

| 도구 | 역할 |
| --- | --- |
| kostsen_check | 텍스트의 발견 위치·심각도·대안을 반환 |
| kostsen_fix | 자동 수정 가능한 표현만 바꾼 텍스트를 반환 |
| kostsen_rules | 적용 프리셋 기준의 규칙 목록을 반환 |

로컬 MCP는 stdin/stdout JSON-RPC로 동작합니다. preset은 각 도구 인자로 선택하며,
CLI와 달리 .kostsenrc.json을 자동 탐색하지 않습니다. 로컬 MCP에는 Hosted MCP의
조직 정책, Bearer 토큰, 10,000자 입력·500개 상세 결과 상한이 적용되지 않습니다.

~~~json
{
  "mcpServers": {
    "kostsen": {
      "command": "npx",
      "args": ["-y", "-p", "kostsen", "kostsen-mcp"]
    }
  }
}
~~~

kostsen_fix 뒤에는 kostsen_check를 다시 호출해 문장 재구성이 필요한 항목과 남은
오류를 확인하세요.

## 초대 전용 Hosted MCP 파일럿

Hosted MCP는 AI 초안을 반복 납품하는 팀이 조직별 문체 정책, 용어·금칙어, 사용량 한도를
검증할 수 있는 최소 파일럿입니다. 공개 가입, 자동 결제, OAuth/OIDC, SSO/SCIM,
셀프서비스 정책 편집, 원문 장기 보관은 제공하지 않습니다.

| 항목 | 파일럿 동작 |
| --- | --- |
| 인증과 정책 | 초대 Bearer 토큰이 조직과 서버 정책을 결정. 클라이언트는 preset·조직·override를 선택하거나 바꿀 수 없음 |
| MCP 도구 | POST /mcp의 kostsen_check, kostsen_fix, kostsen_rules. GET /healthz 제공 |
| 결과 경계 | 입력은 최대 10,000자, 기본·팀 규칙을 합친 상세 발견은 최대 500개, 팀 용어는 최대 100개 |
| 오류 규약 | 요청률 초과는 HTTP 429와 Retry-After, 월 한도 초과는 MCP 결과의 isError: true와 QUOTA_EXCEEDED |
| 요청 형식 | JSON-RPC batch 배열은 HTTP 400 BATCH_NOT_SUPPORTED로 거절 |
| 자동 수정 | 외부 문서를 쓰지 않고 제안 결과만 반환. 편집자가 검토·적용해야 함 |

앱은 원문·매칭 문자열·수정문을 요청 처리 메모리에서만 다루고, 기본 usage JSONL이나
앱 로그에 저장하지 않도록 설계했습니다. 다만 조직·정책 식별자, 입력 길이, 숫자 집계,
지연 시간 등 비원문 메타데이터는 usage JSONL에 남습니다. MCP 클라이언트, TLS proxy,
CDN/WAF/APM이 무엇을 보존하는지는 별도 설정과 계약의 문제이므로 이 앱이 보장하지 않습니다.

토큰은 비밀번호처럼 다루고, 폐기·교체·정책 변경 뒤에는 모든 파일럿 프로세스를
재시작해야 합니다. 설정은 실행 중 자동 reload되지 않습니다.

이 구현은 단일 Node 프로세스와 로컬 JSONL 사용량 저장소를 전제로 합니다. TLS reverse
proxy 뒤의 저용량 초대 파일럿에만 쓰며, 여러 replica, autoscaling, 다중 리전 failover,
공개 고동시성 서비스, 계산 격리를 제공하지 않습니다. 실제 초대 토큰 발급 전에는
운영 체크리스트를 모두 확인해야 합니다.

원격 운영은 npm 설치본에 포함되지 않는 소스 checkout 전용입니다.

- [원격 MCP 운영 안내](https://github.com/SungwookYoon/kostsen/blob/main/apps/remote-mcp/README.md)
- [파일럿 제품 계약과 성공 기준](https://github.com/SungwookYoon/kostsen/blob/main/docs/PILOT_PRODUCT_PLAN.md)
- [출시 체크리스트](https://github.com/SungwookYoon/kostsen/blob/main/docs/PILOT_LAUNCH_CHECKLIST.md)

파일럿은 고객 효과나 유료 수요가 검증됐다는 뜻이 아닙니다. 실제 고객·매출·배포는
별도 계약과 운영 권한이 있어야 하며, 코드·단위 테스트만으로 대신할 수 없습니다.

## VS Code 확장

[VS Code 확장 소스](https://github.com/SungwookYoon/kostsen/tree/main/editors/vscode)는
마크다운·일반 텍스트에서 발견 항목을 표시하고, 명령 팔레트의 kostsen: 번역체 자동 수정으로
안전한 수정안을 적용합니다. 이 디렉터리는 npm kostsen 패키지에 포함되지 않으므로
소스 저장소를 checkout한 유지보수자용입니다.

확장은 .kostsenrc.json의 preset과 rules를 읽습니다. 현재 options는 확장에 반영하지
않으며, VS Code 설정에서 선택할 수 있는 프리셋은 base, webzine, tech, report입니다.

~~~sh
cd editors/vscode
npm run build
code --install-extension kostsen-vscode-<version>.vsix
~~~

마켓플레이스 배포 절차와 확장 전용 설정은
[확장 README](https://github.com/SungwookYoon/kostsen/blob/main/editors/vscode/README.md)를
참고하세요.

## 라이브러리로 쓰기

이 패키지는 ESM입니다.

~~~js
import { lint, fixText, resolveConfig } from "kostsen";

lint("이 도구는 강력한 기능을 가지고 있다.");
// [{ ruleId: "have", line: 1, column: 12, severity: "warning", ... }]

fixText("설치를 필요로 한다.");
// { fixed: "설치가 필요하다.", count: 1 }

const config = resolveConfig({
  preset: "tech",
  overrides: { you: "off" }
});
lint(text, config);
~~~

## 규칙 추가와 기여

[규칙 파일](https://github.com/SungwookYoon/kostsen/blob/main/src/rules.js)에 항목을 추가할 수
있습니다. pattern에는 g 플래그가 필요하고, 자동 수정은 의미 보존이 명확한 경우에만 넣습니다.

~~~js
{
  id: "my-rule",
  severity: "warning",
  pattern: /찾을 표현/g,
  message: "왜 번역체인지",
  suggestion: "자연스러운 대안",
  fix: () => "바꿀 문자열"
}
~~~

규칙을 추가하거나 바꾸면 양성·음성 예문과 회귀 테스트를 함께 보강하세요. 규칙 수를
늘리는 것보다 장르별 오탐·의미 훼손을 줄이는 것이 우선입니다.

## 개발과 검증

로컬 도구의 테스트:

~~~sh
npm test
~~~

원격 파일럿 앱의 테스트:

~~~sh
npm --prefix apps/remote-mcp test
~~~

원격 파일럿의 저장소 사전 점검은 실제 비공개 구성 파일과 usage 경로를 지정한 운영
환경에서 별도로 실행합니다. 이 점검과 테스트 통과는 배포 승인이나 개인정보 처리 적합성
보증이 아닙니다.

~~~sh
npm --prefix apps/remote-mcp run validate-pilot-storage
~~~

## npm 패키지 배포: 로컬 도구만

이 절은 kostsen CLI·라이브러리·로컬 stdio MCP 패키지 배포에만 해당합니다. Hosted MCP
서버 배포 절차는 위 운영 안내를 따릅니다.

~~~sh
npm login
npm version patch
npm pack --dry-run
npm publish
~~~

## 라이선스

[MIT License](https://github.com/SungwookYoon/kostsen/blob/main/LICENSE)
