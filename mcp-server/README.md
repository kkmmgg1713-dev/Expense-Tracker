# 가계부 연결 서버 (MCP)

Claude 대화에서 "점심 김밥 5천원"처럼 말하면 가계부 앱에 내역을 추가하는 서버입니다. Cloudflare Workers에서 실행됩니다.

- **할 수 있는 것:** 내역 한 건 추가(`add_entry`), 예산구분 이름 조회(`list_categories`)
- **할 수 없는 것:** 기존 내역 수정·삭제. 그런 기능 자체가 없습니다.
- **인증:** 앱과 같은 Google 로그인. `OWNER_EMAIL`로 지정한 계정만 연결할 수 있습니다.

## 배포 (PC에서 한 번)

준비물: Node.js 22 이상, 무료 Cloudflare 계정

1. 이 폴더에서 설치하고 배포합니다. 로그인 창이 열리면 허용합니다.
   ```sh
   cd mcp-server
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   끝나면 `https://expense-ledger-mcp.<계정이름>.workers.dev` 주소가 나옵니다. 저장소(KV)는 자동으로 만들어지고 `wrangler.jsonc`에 `id`가 추가됩니다. 비밀값이 아니니 그대로 두세요.
2. 가계부 앱에 로그인하는 Google 이메일을 등록합니다. 명령을 실행하면 입력란이 나옵니다.
   ```sh
   npx wrangler secret put OWNER_EMAIL
   ```
3. [Firebase 콘솔](https://console.firebase.google.com/project/expense-tracker-52bf4/authentication/settings) > Authentication > 설정 > **승인된 도메인**에 1번 주소를 `https://` 없이 추가합니다.
4. PC 브라우저로 [claude.ai 커넥터](https://claude.ai/customize/connectors)를 열고 **+ Add > Add custom connector**를 누릅니다.
   - 주소: 1번 주소 뒤에 `/mcp`를 붙입니다. 예: `https://expense-ledger-mcp.<계정이름>.workers.dev/mcp`
   - 로그인 방식: **OAuth > Claude's OAuth client (CIMD)**
   - 연결을 누르고 **Google 로그인하고 허용**을 누릅니다.
5. 대화에서 **+ > Connectors**로 이 연결을 켜고 "점심 김밥 5천원 가계부에 넣어줘"라고 말해 봅니다.

## 비용

개인 사용이면 무료 사용량 안입니다. 내역 한 건에 서버 요청 몇 번, Firestore 읽기 1회와 쓰기 1회를 씁니다.

| 서비스 | 무료 한도 (2026년 12월 확인) |
|---|---|
| Cloudflare Workers | 하루 요청 100,000회, 요청당 CPU 10ms |
| Cloudflare KV | 하루 읽기 100,000회, 쓰기 1,000회 |
| Firestore | 하루 읽기 50,000회, 쓰기 20,000회 (앱 사용량과 합산) |

Workers 무료 플랜은 한도를 넘으면 요금이 나오는 대신 요청이 실패합니다. claude.ai 무료 플랜은 커스텀 연결을 1개까지 쓸 수 있습니다.

## 알아둘 점

- 가계부에는 날짜 칸이 없어서 내역은 월 단위로 들어갑니다. 날짜를 말하면 비고에 적습니다. 월을 말하지 않으면 한국 시간 기준 이번 달입니다.
- 앱이 열려 있으면 추가한 내역이 실시간으로 나타납니다. 앱에서 입력 중이면 입력이 끝난 뒤 나타납니다.
- 가계부 전체 용량이 약 900KB를 넘으면 앱 저장이 멈춥니다. 이 서버는 전체 용량을 검사하지 않으므로, 앱에 용량 안내가 나오면 오래된 내역을 정리해 주세요.
- 180일 동안 쓰지 않으면 다시 연결해야 합니다.
- 사용을 멈추려면 claude.ai에서 연결을 삭제하고 `npx wrangler delete`로 서버를 지웁니다.

## 테스트

```sh
npm test
```
