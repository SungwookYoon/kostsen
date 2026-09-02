# Hosted MCP 파일럿 출시 체크리스트

이 체크리스트는 kostsen 원격 MCP의 **초대 전용·수동 계약 파일럿**용이다. 완료 표시는
결제 SaaS, OAuth/SSO, 엔터프라이즈 SLA 또는 개인정보 처리 적합성의 보증이 아니다.

## 출시 승인 전

- [ ] 고객·문서 유형·파일럿 기간·담당자·성공 지표가 문서화되어 있다.
- [ ] 고객이 원문을 원격 처리에 보내도 되는 권한과 내부 승인 경로를 확인했다.
- [ ] 고객마다 별도 조직 ID와 절대 재사용하지 않는 `incarnationId` UUID, 정책 ID/version, 월 한도, 만료일이 설정되어 있다.
- [ ] `npm run create-pilot-token` 등으로 충분히 긴 무작위 실제 토큰을 한 번만 발급했고 구성 파일에는 SHA-256 해시만 있다.
- [ ] 예제 토큰, 테스트 토큰, 실고객 정책과 원문이 git, 이미지 layer, CI artifact에 없다.
- [ ] 실제 정책·usage 디렉터리가 checkout 밖에 있고 root `.dockerignore`가 `private/`, `pilot-data/`, 원격 앱 data, `.env*`, 인증서 파일을 build context에서 제외하는지 확인했다.
- [ ] `PILOT_CONFIG_PATH`와 usage log의 부모 디렉터리는 서비스 계정만 접근할 수 있다.
- [ ] 구성 파일이 손상·누락되거나 usage log mount가 읽기 전용/잘못된 경로이면 listener를 열지 않고 fail closed하는지 확인했다.
- [ ] 실제 환경 변수로 `npm --prefix apps/remote-mcp run validate-pilot-storage`를 실행했고, JSONL 오류 시 파일을 삭제하지 않고 백업·대조·승인으로 복구할 담당자를 정했다.
- [ ] `npm test`와 `npm --prefix apps/remote-mcp test`가 현재 lockfile 기준으로 통과했다.

## 배포 경계

- [ ] Node listener는 loopback 또는 private network에만 bind했고, public ingress는 TLS proxy 하나다.
- [ ] non-loopback bind가 꼭 필요하면 `PILOT_ALLOW_PUBLIC_BINDING=true`를 명시했고, 이것이 TLS·ACL 승인이 아니라는 점을 확인했다.
- [ ] `PILOT_ALLOWED_HOSTS`에 실제 hostname만 명시했으며 wildcard/개발 hostname을 제거했다.
- [ ] 공개 bind이면 `PILOT_ALLOWED_ORIGINS`에도 명시적인 hostname 목록이 있고, scheme·path·port를 넣지 않았다.
- [ ] HTTPS 인증서, 갱신, HTTP→HTTPS redirect, 보안 헤더는 proxy에서 확인했다.
- [ ] proxy·APM·WAF·CDN이 `Authorization` header 또는 request/response body를 기록하지 않는다.
- [ ] proxy가 Node JSON parser보다 앞에서 IP별 rate/concurrency, request header/body timeout, 64kb body 상한을 강제한다. real-IP 복원은 신뢰한 proxy에서만 한다.
- [ ] Nginx 등의 proxy에서 request/response buffering 및 temporary-file spool을 끄고, access/error/APM 로그에 원문·Bearer·parser error body가 없는지 확인했다.
- [ ] `POST /mcp`와 `GET /healthz` 외의 공개 route가 없다.
- [ ] proxy body limit과 `PILOT_JSON_LIMIT`이 64kb 이하이며 `PILOT_MAX_TEXT_LENGTH`가 10,000 이하, `PILOT_MAX_FINDINGS`가 검증한 응답 예산 안이다.
- [ ] host firewall/security group이 Node upstream을 인터넷에서 차단한다.
- [ ] health probe가 `PILOT_ALLOWED_HOSTS`의 공개 Host header를 명시한다. `127.0.0.1` 기본 Host가 거절되는 구성도 정상으로 취급한다.
- [ ] usage JSONL을 백업한다면 암호화, 접근 권한, 보존·파기 일정을 정했다.
- [ ] 컨테이너라면 구성 mount는 read-only이고 usage volume만 write 권한이 있으며, image build 전에 외부 비밀 경로가 build context가 아닌지 확인했다.

## 초대 발급과 스모크 테스트

- [ ] 별도 테스트 조직/토큰으로 401(토큰 없음·무효), 입력 한도 오류, HTTP 429 rate limit, 월 한도 `QUOTA_EXCEEDED` MCP 오류를 확인했다.
- [ ] JSON-RPC batch 배열이 HTTP `400` `BATCH_NOT_SUPPORTED`로 거절되며, rate/quota를 차감하지 않는지 확인했다.
- [ ] 정상 토큰으로 MCP handshake, `kostsen_rules`, `kostsen_check`, `kostsen_fix`를 모두 확인했다.
- [ ] 정책 override와 팀 용어 규칙이 해당 조직에만 적용되고 MCP 인자로 바뀌지 않는지, scope 없는 도구가 목록에 나타나지 않는지 확인했다.
- [ ] 게이트 정책에서 code fence, 인용문, `kostsen-disable-*` 주석으로 기본/팀 규칙을 우회할 수 없는지 확인했다. 예외를 server config에서 켰다면 `suppressions.teamTermFindings`를 검토한다.
- [ ] usage event에 원문, 매칭 문자열, 수정문, Bearer 토큰이 없는지 확인했다.
- [ ] malformed JSON과 body-limit 초과 요청의 응답·애플리케이션 로그·APM에 sentinel 원문이 없는지 확인했다.
- [ ] 재시도 가능한 클라이언트는 요청마다 무작위 `Idempotency-Key`를 만들고, 같은 도구·같은 원문의 5분 내 재시도에만 같은 키를 보내는지 확인했다.
- [ ] 유효하지 않거나 퇴역한 토큰은 사용량을 차감하지 않고 거절되는지 확인했다.
- [ ] 64kb 유효 JSON + 무효 토큰의 burst가 proxy에서 제한되고 Node CPU를 점유하지 않는지 부하 테스트했다.
- [ ] MCP 클라이언트 담당자에게 endpoint, 토큰 취급, 입력 길이, 결과 검토 책임을 전달했다.
- [ ] 운영 연락처와 토큰 폐기/교체 절차를 고객에게 안내했다.

## 파일럿 중·종료

- [ ] 매주 실제 문서만 기준으로 편집 시간, 제안 수용률, 치명적 의미 훼손, 재사용을 점검한다.
- [ ] 치명적 의미 훼손 1건이면 자동 적용을 중지하고 해당 정책/규칙을 검토한다.
- [ ] 401/429/5xx 비율, proxy rate-limit 거절, 원문 미보관 원칙 위반 여부를 메타데이터로 점검한다.
- [ ] 단일 프로세스의 JSONL quota/rate limit을 여러 replica에서 사용하지 않는다.
- [ ] 계약 종료 시 토큰을 비활성화·교체하고 **모든** 파일럿 프로세스를 재시작한 뒤 필요한 usage metadata를 계약상 보존 기간 후 파기한다.
- [ ] 3개 독립 고객의 유료 연장, 품질, 안전 지표를 검토하기 전에는 OAuth, 결제, SSO, self-service 확장을 시작하지 않는다.
