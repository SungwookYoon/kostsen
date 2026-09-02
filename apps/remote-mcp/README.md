# kostsen hosted MCP pilot

이 디렉터리는 **초대받은 팀만 쓰는 원격 MCP 파일럿**이다. 공개 SaaS, 자동 결제
서비스, 또는 로컬 kostsen의 대체품이 아니다. 목적은 고객별 한국어 문체 정책이 실제로
편집 시간을 줄이는지를 안전한 범위에서 검증하는 것이다.

| 구분 | 제공 범위 | 상태 |
| --- | --- | --- |
| 로컬 kostsen | CLI, stdio MCP, 기본 규칙·프리셋 | MIT 코드로 무료 |
| hosted pilot | Bearer 초대 토큰, 조직 정책, 사용량 한도, 원격 MCP | 초대 전용·수동 계약/청구 |
| 향후 팀 정책 제품 | 정책 편집·변경 이력·팀 리포트·지원 | 파일럿 검증 뒤에만 검토 |

따라서 이 저장소에는 결제, OAuth/OIDC, SSO/SCIM, 고객 초대 UI, 자동 문서 발행,
원문 장기 보관이 없다. 사업성의 통과 기준과 비목표는
[제품 계약](../../docs/PILOT_PRODUCT_PLAN.md)에 정의되어 있다.

## 제공 API

서버는 `POST /mcp`에서 stateless HTTP MCP를 제공하고 `GET /healthz`에서 단순 상태
확인을 제공한다. 인증된 토큰의 조직 정책만 적용되며, MCP 호출자가 preset, 조직 ID,
정책 ID 또는 규칙 override를 보낼 수 없다.

파일럿은 HTTP 요청 하나에 MCP operation 하나만 지원한다. JSON-RPC batch 배열은 월 한도,
요청률, `Idempotency-Key`가 여러 도구 호출에 공유되는 것을 막기 위해 HTTP `400`,
`BATCH_NOT_SUPPORTED`로 거절한다.

제공 도구는 다음 세 개다.

- `kostsen_check({ text })`
- `kostsen_fix({ text })`
- `kostsen_rules()`

토큰에 없는 도구 scope는 `tools/list`에 아예 나타나지 않는다. 기본 규칙과 팀 용어 규칙을
합쳐 최대 500개의 finding 상세만 결과에 포함한다. 잘린 `check`는 `findingsTruncated: true`,
`displayedFindingCount`, 그리고 실제 반환 수와 일치하는 `truncation.baseFindings` 및/또는
`truncation.teamTermFindings`를 돌려준다. 각 source 항목에는 `limit`, `returned`, `total`,
`omitted`, severity별 `omittedCounts`가 있다. `check`의 최상위 `counts`·`clean`은 잘린 뒤가
아닌 전체 문서 기준이며, `fix`의 전체 미해결 건수는 `remainingIssues`와
`remainingFindingsTruncated`를 기준으로 확인한다.
서버 정책이 예외를 허용한 경우에만 `suppressions.teamTermFindings`가 코드 블록,
inline 지시어, 인용문 때문에 생략된 팀 용어 건수를 표시한다.

`check`와 `fix`의 원문은 요청 처리 중 메모리에서만 사용한다. 서버의 결과는 MCP
클라이언트에 반환되므로, 클라이언트 자체의 대화·로그 보존 정책은 별도로 검토해야 한다.

요청 속도 한도를 넘으면 HTTP `429`와 `Retry-After`를 반환한다. 반면 인증 뒤 도구 실행
시점에 판정하는 조직의 월 사용 한도는 정상 MCP 응답 안의 `isError: true`,
`error.code: "QUOTA_EXCEEDED"`로 반환된다. MCP 클라이언트는 HTTP 상태만 보지 말고
도구 결과의 오류 여부도 처리해야 한다.

## 실행 전제

- Node.js 20 이상과 npm
- 서비스 계정만 읽을 수 있는 파일 시스템 위치
- 실제 HTTPS 호스트명
- reverse proxy 또는 로드 밸런서에서 종료하는 TLS

이 앱은 root 패키지와 별도다. root의 의존성 없는 로컬 CLI/MCP 동작에는 영향을 주지
않는다.

## 로컬 파일럿 실행

1. 의존성을 설치한다.

   ```sh
   cd apps/remote-mcp
   npm ci
   ```

2. `config/pilot.example.json`을 **저장소 밖의 비공개 경로**로 복사해 팀, 정책, 토큰
   해시, 월별 사용 한도를 설정한다. 예제 토큰과 토큰 해시는 실제 환경에서 재사용하지
   않는다. 실토큰은 발급 시 한 번만 초대받은 팀에 전달하고, 구성 파일에는 SHA-256 해시만
   둔다. 구성 파일은 평문 `token` 필드를 허용하지 않는다. 새 초대 토큰은 보호된 터미널에서
   아래 명령으로 만들고, 화면에 한 번 출력되는 `token`은 안전한 비밀 전달 경로로만 보낸다.
   `tokenHash`만 구성 파일의 `tokens[].tokenHash`에 복사한다.

   ```sh
   npm run create-pilot-token
   ```

3. 환경을 내보낸다. `.env.example`은 자동으로 읽히지 않는 참고 파일이다.

   ```sh
   export PILOT_CONFIG_PATH=/absolute/private/path/pilot.json
   export PILOT_USAGE_LOG_PATH=/absolute/private/path/pilot-usage.jsonl
   export HOST=127.0.0.1
   export PORT=3000
   export PILOT_ALLOWED_HOSTS=localhost,127.0.0.1
   export PILOT_ALLOWED_ORIGINS=localhost,127.0.0.1
   export PILOT_ALLOW_PUBLIC_BINDING=false
   export PILOT_MAX_TEXT_LENGTH=10000
   export PILOT_MAX_FINDINGS=500
   export PILOT_JSON_LIMIT=64kb
   npm run validate-pilot-storage
   npm start
   ```

4. 같은 호스트에서 상태만 확인한다.

   ```sh
   curl --fail http://127.0.0.1:3000/healthz
   ```

`PILOT_CONFIG_PATH`는 필수다. `PILOT_USAGE_LOG_PATH`를 생략하면 이 패키지 기준
`./data/pilot-usage.jsonl`을 쓴다. 서버는 usage 경로의 부모를 만들려고 시도하지만,
서비스 계정만 쓰기 권한을 갖는 비공개 디렉터리를 미리 준비하는 편이 안전하다.
`PILOT_MAX_TEXT_LENGTH`의 기본값은 10,000자이며 core 한도를 넘길 수 없다.
`PILOT_MAX_FINDINGS`의 기본값이자 상한은 500개다. `PILOT_JSON_LIMIT`의 기본값이자
상한은 `64kb`다.

`npm run validate-pilot-storage`는 listener를 열지 않고 구성, 기존 JSONL 형식, usage log
쓰기 가능 여부를 확인한다. 실패 출력은 민감 경로나 원문을 포함하지 않는 event/code뿐이다.
프로세스가 `USAGE_LOG_INVALID` 또는 `USAGE_LOG_UNAVAILABLE`로 시작하지 못하면 JSONL을
삭제·잘라내거나 빈 파일로 바꾸지 않는다. 해당 파일을 보존하고, 보호된 백업과 고객 요청
기록을 대조해 마지막 사용량을 복구·승인한 뒤에만 재기동한다.

### 초대 구성 형식

구성은 strict JSON이며 최상위 필드는 `version: 1`, `organizations`, `tokens`뿐이다.
조직에는 사람/계약 식별용 `id`, **절대 재사용하지 않는 UUID** `incarnationId`, `name`,
`monthlyQuota`, `policy`가 필수고 `rateLimit`을 생략하면
조직별 60요청/60초가 적용된다. `rateLimit`을 지정할 때는
`{ "maxRequests": 양의_정수, "windowSeconds": 양의_정수 }` 형식이다. 월 한도는 UTC
달력월 기준으로 집계된다.

정책에는 `id`, `version`, `name`, `preset`이 필수다. 필요하면 kostsen 규칙 ID에 대한
`overrides`, server-only `options`, literal 팀 용어 `terms`를 넣는다. `options`의
`maskQuotes`, `ignoreCodeBlocks`, `allowInlineDisables`는 모두 기본값이 `false`다.
즉 호스팅된 팀 정책 게이트에서는 문서 작성자가 인용문·코드 펜스·`kostsen-disable-*`
주석으로 위반을 숨길 수 없다. 이 예외들은 **정책 서버 관리자만** 명시적으로 켤 수 있고,
제안형 편집 보조 정책에서만 사용한다. 토큰에는 `id`,
`organizationId`, 64자리 SHA-256 `tokenHash`, `enabled`, ISO 8601 `expiresAt`, 하나 이상의
`scopes`가 필요하다. 허용 scope는 `tools:check`, `tools:fix`, `tools:rules`, `tools:*`다.
팀 용어는 파일럿 안전 경계상 최대 100개다. 정확한 전체 예시는
[pilot.example.json](config/pilot.example.json)을 기준으로 삼는다.

초대받은 클라이언트에는 HTTPS MCP endpoint와 해당 팀의 Bearer 토큰만 전달한다.

```text
MCP endpoint: https://mcp.example.com/mcp
Authorization: Bearer <invite-token>
```

토큰은 비밀번호처럼 취급한다. 채팅, 티켓, 화면 공유, URL query string, 브라우저 저장소에
넣지 말고 유출·퇴사·계약 종료 시 설정에서 해당 토큰을 비활성화하거나 교체한 뒤 **모든
파일럿 프로세스를 즉시 재시작**한다. 이 단일 프로세스 파일럿은 설정 파일을 자동 reload하지
않으므로 파일만 수정해서는 실행 중인 토큰이 폐기되지 않는다. 토큰을 발급하는 HTTP endpoint는
의도적으로 제공하지 않는다.

MCP 클라이언트가 재시도를 한다면 논리적으로 같은 `check` 또는 `fix` 호출에는 같은,
암호학적으로 무작위인 `Idempotency-Key` HTTP 헤더를 보낸다. 서버는 토큰별 keyed hash로
도구·입력·5분 재시도 창을 묶어 원문이나 키 원문 없이 중복 월 사용량 차감을 막는다. 같은 키라도
다른 문서면 별도 사용량이며, 5분 뒤 재실행도 새 사용량이다. 헤더가 없으면 서버는 요청마다 새
키를 만들므로 네트워크 재시도는 별도 사용량으로 계산될 수 있다. 문서 ID, 사용자 ID, 원문 일부를
idempotency key로 쓰지 않는다.

## 공개 배포: TLS reverse proxy 필수

Node 프로세스를 인터넷에 직접 노출하지 않는다. `HOST=127.0.0.1`로 bind하고 방화벽도
upstream 포트의 외부 접근을 차단한 뒤, TLS를 종료하는 프록시만 공개한다. `PILOT_ALLOWED_HOSTS`
에는 실제 공개 hostname만 쉼표로 넣는다. 예를 들어 `mcp.example.com`을 쓰며, scheme,
path, wildcard, 임의의 `Host` 헤더를 넣지 않는다. `PILOT_ALLOWED_ORIGINS`도 같은 hostname
형식으로 명시해 `Origin` 헤더를 검증한다. 둘 다 port-agnostic이므로 `https://`나 `:443`은
넣지 않는다. origin 목록을 생략하면 현재 서버는 host 목록을 fallback으로 쓰지만, 공개
파일럿에서는 명시적으로 설정해 배포 의도를 드러낸다. `HOST=0.0.0.0` 또는 `::`는
`PILOT_ALLOWED_HOSTS`만으로는 시작되지 않으며 `PILOT_ALLOW_PUBLIC_BINDING=true`라는
명시적 승인도 필요하다. 이 승인도 TLS·프록시·upstream ACL을 대체하지 않는다.

Nginx 예시는 다음과 같다. 인증 헤더를 upstream으로 전달하되, 어떤 로그 포맷도
`Authorization` 또는 요청 본문을 기록하지 않도록 운영 설정을 확인해야 한다. JSON 파싱은
Bearer 인증보다 먼저 일어나므로, 무효 토큰의 큰 요청이 Node까지 도달하지 않게 **proxy에서**
IP별 요청률·동시 연결·body/header timeout을 강제한다. 아래 `limit_*_zone`은 `http` 블록에
한 번만 선언한다. 앞단 LB가 있다면 신뢰한 LB에 대해서만 real-IP를 복원한 뒤 실제 client IP를
key로 쓴다. 임의의 `X-Forwarded-For`를 신뢰하면 안 된다.

```nginx
# nginx.conf의 http 블록
limit_req_zone $binary_remote_addr zone=kostsen_mcp_ip:10m rate=10r/s;
limit_conn_zone $binary_remote_addr zone=kostsen_mcp_conn:10m;

server {
    listen 443 ssl http2;
    server_name mcp.example.com;

    # ssl_certificate / ssl_certificate_key는 인증서 관리자 설정에 맞게 둔다.
    client_max_body_size 64k;
    client_header_timeout 10s;
    client_body_timeout 10s;
    send_timeout 30s;

    location = /healthz {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
    }

    location = /mcp {
        # 인증 전 parser/connection 보호. 실제 파일럿 트래픽에 맞춰 측정 후 조정한다.
        limit_req zone=kostsen_mcp_ip burst=20 nodelay;
        limit_conn kostsen_mcp_conn 10;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Authorization $http_authorization;
        # Do not spool document bodies to nginx temporary files.
        proxy_request_buffering off;
        # kostsen_fix 응답도 문서 길이에 가까울 수 있으므로 response body를
        # nginx temporary file에 spool하지 않는다.
        proxy_buffering off;
        proxy_max_temp_file_size 0;
        proxy_read_timeout 30s;
    }
}
```

TLS 인증서 갱신, HTTP→HTTPS 리디렉션, proxy access/error log의 민감 정보 차단,
upstream 방화벽은 배포 환경의 책임이다. CDN/로드 밸런서를 쓰더라도 원문 요청 body를
저장·분석하지 않도록 해당 서비스의 로그·WAF·APM 설정을 검토한다.

## Docker

이미지는 저장소 root를 build context로 사용한다. 그래야 원격 앱이 공유 lint 엔진을
읽을 수 있다. root의 [`.dockerignore`](../../.dockerignore)는 알려진 비밀 경로·환경 파일·
usage 데이터를 build context에서 제외한다. 그러나 실제 정책 파일과 usage 디렉터리는
**반드시 저장소 checkout 밖**에 두어야 한다. build context 안의 임의 이름 비밀 파일까지
자동으로 발견·보호할 수는 없다.

```sh
docker build -f apps/remote-mcp/Dockerfile -t kostsen-remote-mcp-pilot .
```

호스트의 비공개 구성 파일은 read-only로 mount하고, 사용량 로그만 별도 writable volume에
쓴다. 아래 경로는 checkout 밖의 서비스 계정 전용 경로다.

```sh
export KOSTSEN_PILOT_CONFIG=/srv/kostsen/pilot/pilot.json
export KOSTSEN_PILOT_DATA=/srv/kostsen/pilot-data

docker run --rm --init \
  --name kostsen-pilot \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --cap-drop ALL --security-opt no-new-privileges \
  --publish 127.0.0.1:3000:3000 \
  --mount type=bind,src="$KOSTSEN_PILOT_CONFIG",dst=/run/kostsen/pilot.json,readonly \
  --mount type=bind,src="$KOSTSEN_PILOT_DATA",dst=/data \
  --env PILOT_CONFIG_PATH=/run/kostsen/pilot.json \
  --env PILOT_USAGE_LOG_PATH=/data/pilot-usage.jsonl \
  --env HOST=0.0.0.0 \
  --env PORT=3000 \
  --env PILOT_ALLOWED_HOSTS=mcp.example.com \
  --env PILOT_ALLOWED_ORIGINS=mcp.example.com \
  --env PILOT_ALLOW_PUBLIC_BINDING=true \
  --env PILOT_MAX_TEXT_LENGTH=10000 \
  --env PILOT_MAX_FINDINGS=500 \
  --env PILOT_JSON_LIMIT=64kb \
  kostsen-remote-mcp-pilot
```

컨테이너 내부에서 `HOST=0.0.0.0`은 정상이며, host publish가 loopback으로 제한되어 있다.
공개 TLS proxy가 다른 호스트에 있다면 네트워크 ACL로 3000 포트를 그 프록시만 접근하게
제한한다. bind mount한 `pilot-data`는 컨테이너의 `node` 사용자에게만 필요한 쓰기 권한을
주고, 로그 volume은 이미지 갱신 전에 백업·권한·보존 기간을 점검한다.
`PILOT_ALLOWED_HOSTS=mcp.example.com`일 때 컨테이너/오케스트레이터 health probe도 반드시
그 Host를 써야 한다. 예: `curl --fail --header 'Host: mcp.example.com' http://127.0.0.1:3000/healthz`.
기본 `Host: 127.0.0.1` probe는 의도적으로 host 검증에서 거절될 수 있다.

## 데이터와 보안 경계

| 항목 | 처리 방식 |
| --- | --- |
| 문서 원문, 매칭 문자열, 수정문 | 요청 수명 동안 메모리에서 처리; 기본 DB·usage log·애플리케이션 로그에 미보관 |
| 토큰 | 구성 파일에는 SHA-256 해시만 저장; 전달받은 Bearer 값은 인증 처리 외 저장·로그 금지 |
| 정책 | 서버 측 구성 파일에서 조직에 연결; MCP 인자로 선택·변경 불가 |
| usage event | event UUID·시각, 조직 ID와 재사용 불가 incarnation UUID, 토큰/정책 ID·version, UTC billing month, 도구명, opaque idempotency hash, 입력 길이·지연 시간·숫자 집계만 JSONL append |
| 사용 한도 | 조직별 월 한도와 조직별 rate limit을 구성 파일로 강제 |

usage event의 숫자 집계는 error/warning/info 개수, 자동 수정 수, 남은 이슈 수일 수 있지만
원문, 매칭 문자열, finding 메시지, 수정문, Bearer 토큰은 허용되지 않는다. Idempotency key도
원문이나 식별자를 넣지 않고 난수로 만든다. 정책 파일에는 팀의 용어·금칙어가 있을 수 있으므로 비밀 데이터로 취급한다. 최소 권한의
서비스 계정으로 실행하고 구성 및 usage 디렉터리를 해당 계정만 읽고 쓸 수 있게 한다.
운영자가 문서 품질 이슈를 조사해야 해도 원문을 서버 로그로 켜지 않는다. 고객이 원문 제출을
요청한 경우에도 별도 동의·안전한 전송 경로·보존 기한을 정한 뒤에만 처리한다.
성공 사용량 event는 응답 전에 파일 descriptor를 `fsync`한다. 디스크·전원 장애 뒤 잘린
JSONL tail은 과소 청구보다 정합성을 우선해 fail closed한다. 위 복구 절차 없이 자동 삭제하지
않는다.

JSONL usage log에는 자동 보존 기간·자동 삭제 기능이 없다. 운영자는 계약에 맞는 보존 기한,
암호화 백업, rotation, 파기 절차를 정하고 종료한 팀의 로그 접근 권한을 회수해야 한다.
현재 usage event 형식은 incarnation UUID를 포함한 v2다. 출시 전 prototype v1 JSONL이
있다면 새 파일로 archive/reset하고, 운영 중 형식 변경은 별도 migration 절차 없이 하지 않는다.

이 경계는 법률 자문이나 처리위탁 계약을 대체하지 않는다. 고객의 개인정보·기밀문서 사용
승인, 처리 위치, 보존·파기, 사고 통지 의무는 실제 판매 지역과 계약에 맞춰 별도 검토한다.

## 한계와 운영 판단

이 구현은 **단일 Node 프로세스용 파일럿**이다. 사용량 JSONL, 월 한도 집계, 조직 rate
limit은 프로세스/호스트 간에 공유되지 않는다. 따라서 여러 replica, 자동 확장, 다중 지역
failover, 무중단 배포에는 쓰지 않는다. 그런 배포는 원자적 quota store, 중앙 rate limit,
정책/감사 저장소와 부하·복구 검증을 추가한 뒤 별도 설계한다.

입력은 기본 최대 10,000자이고, 팀 용어는 최대 100개이며, 한 호출의 반환 finding은 기본 최대이자 상한인 500개다. 이는 긴 입력의 정규식 CPU 비용을 줄이는 경계이지
전면적인 계산 격리나 실행 시간 제한이 아니다. 현재 파일럿은 초대된 저용량 팀만 대상으로
하며, 공개 인터넷 self-service 또는 높은 동시성 트래픽을 받기 전에 worker 격리, timeout,
동시성 제어, 재현 가능한 성능 예산을 추가해야 한다.

자동 수정은 외부 문서를 변경하지 않고 제안 결과만 반환한다. 편집자가 반드시 검토해야 하며,
AI 탐지·우회 또는 문서의 사실성 보증을 주장하지 않는다.

## 배포 전 확인

[파일럿 출시 체크리스트](../../docs/PILOT_LAUNCH_CHECKLIST.md)를 모두 확인한 뒤에만
실제 초대 토큰을 발급한다. 파일럿을 종료·연장·확대할 판단은 기능 호출 수가 아니라 편집
시간, 치명적 의미 훼손, 유료 연장이라는 제품 계약의 기준으로 한다.
