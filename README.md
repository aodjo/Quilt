# Quilt

우리 서버에서 쓰는 팀 워크스페이스, Quilt. 문서를 함께 쓰고 업무를 보드와 캘린더로 관리하세요.

[![Quilt 최신 릴리스](https://img.shields.io/github/v/release/aodjo/Quilt?label=Quilt&color=6554C0)](https://github.com/aodjo/Quilt/releases/latest)
[![AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-2E7D32)](LICENSE)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-1967C2?style=flat&logo=docker&logoColor=white)](#docker로-시작하기)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-C45113?style=flat&logo=cloudflare&logoColor=white)](#cloudflare-workers)
[![GitHub Stars](https://img.shields.io/github/stars/aodjo/Quilt?style=flat&logo=github&label=Stars&color=E3B341)](https://github.com/aodjo/Quilt)

## 목차

- [배포 환경 비교](#배포-환경-비교)
- [Docker로 시작하기](#docker로-시작하기)
- [처음 로그인하기](#처음-로그인하기)
  - [외부 공개 및 선택 설정](#외부-공개-및-선택-설정)
  - [로그인 방식 변경](#로그인-방식-변경)
- [Cloudflare Workers](#cloudflare-workers)
  - [처음 배포할 때 업데이트 연결하기](#처음-배포할-때-업데이트-연결하기)
- [서버 업데이트](#서버-업데이트)
- [수동 백업과 복구](#수동-백업과-복구)
- [라이선스](#라이선스)

## 배포 환경 비교

| 기능 | Docker 단일 서버 | Cloudflare Workers |
|---|---|---|
| 데이터 | SQLite와 로컬 파일 | D1과 Durable Objects, 선택 사항으로 R2 |
| 자체 로그인 또는 Google 로그인 | 지원 | 지원 |
| 문서·데이터베이스 게시 및 공개 해제 | 지원 | 지원 |
| 문서 실시간 공동 편집 | WebSocket과 Yjs | Durable Objects, WebSocket과 Yjs |

두 환경 모두 한국어와 영어를 지원합니다. 기기에서 암호화한 문서는 실시간 공동 편집 대상에서 제외됩니다. Docker와 Workers에 각각 설치한 Quilt의 데이터는 자동으로 동기화되지 않습니다.

## Docker로 시작하기

Docker Compose가 설치된 환경에서 저장소를 내려받고 루트 디렉터리에서 실행합니다.

```sh
docker compose up -d
```

첫 실행 때 Docker가 이미지를 빌드하고 Quilt가 데이터베이스와 세션 키를 생성합니다. 호스트에 Node.js를 설치하거나 `.env`를 만들 필요가 없습니다. [http://localhost:8788](http://localhost:8788)을 열면 초기 설정이 시작됩니다.

기본 포트를 이미 사용 중이라면 `QUILT_PORT=8790 docker compose up -d`로 포트를 변경할 수 있습니다. 별도의 설치를 추가하려면 다른 프로젝트 이름과 포트를 함께 지정하세요. 예를 들어 `QUILT_PORT=8790 docker compose -p quilt-second up -d`는 독립된 데이터 볼륨을 사용합니다. 이후에도 같은 프로젝트 이름과 포트를 사용하세요.

```sh
docker compose ps
curl --fail http://localhost:8788/healthz
```

## 처음 로그인하기

**새 설치에서는 처음 설정을 저장한 사람이 관리자를 지정합니다.** 외부에 공개하기 전에 초기 설정을 마치세요. 원격 서버에서는 설정을 마칠 때까지 설치 담당자만 접속할 수 있도록 접근을 제한하세요.

1. 초기 설정 화면에서 관리자 이메일을 입력합니다.
2. **자체 로그인**을 선택하면 새 관리자 비밀번호를 12자 이상으로 입력하고 한 번 더 입력해 확인합니다. **Google 로그인**을 선택하면 표시된 리디렉션 URI를 Google의 웹 애플리케이션용 OAuth 클라이언트에 등록하고 클라이언트 ID와 보안 비밀번호를 입력합니다.
3. 저장 후 관리자 이메일로 로그인합니다. 같은 데이터베이스에 계정이나 로그인 설정이 있으면 초기 설정 화면과 API가 닫힙니다. 새 데이터베이스를 연결하면 별도의 설치로 시작합니다.

### 외부 공개 및 선택 설정

로컬에서 설정을 마친 뒤 외부에 공개할 때는 저장소 루트의 `.env`에 다음 두 값을 실제 도메인으로 지정합니다. 기존 파일이 있다면 다른 값은 유지하세요.

```dotenv
PUBLIC_ORIGIN=https://notes.example.com
DOMAIN=notes.example.com
```

도메인의 DNS와 80·443 포트를 준비한 다음 같은 프로젝트에서 `docker compose --profile public up -d`로 Caddy를 함께 실행합니다. Google 로그인은 새 주소의 `/api/auth/google/callback`도 등록하세요. 다른 프록시를 사용하면 `/api/collaboration/*`에 WebSocket 연결을 전달하세요. 데이터 볼륨은 한 번에 하나의 Quilt 서버에만 연결합니다.

자동 생성한 세션 키는 `quilt-data` 볼륨의 `/data/.session-secret`에 보관합니다. 기존에 `SESSION_SECRET`을 직접 지정한 설치에서는 해당 값을 계속 사용하세요. 환경 변수로 지정한 키는 볼륨에 복사하지 않습니다. 기존 데이터베이스의 키가 없거나 손상되면 서버가 시작되지 않으므로 원래 키를 복원하세요.

관리자 이메일을 배포 설정에서 지정하려면 `ADMIN_EMAIL`을 사용합니다. 이 값이 있으면 초기 설정에서 이메일 입력란을 숨기고, 저장된 이메일보다 배포 설정을 우선합니다.

`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAIL`을 모두 지정하면 빈 설치에서 Google 관리자를 초대합니다. Google이 해당 이메일을 확인한 후 관리자 권한이 활성화됩니다.

### 로그인 방식 변경

**관리자 → 로그인 방식**에서 한 가지를 선택합니다. 전환하는 관리자의 현재 세션을 제외한 다른 세션이 종료됩니다.

- **자체 로그인**으로 전환할 때는 관리자 비밀번호를 새로 정합니다. 사용자 관리에서 새 사용자에게 임시 비밀번호를 지정합니다. 비밀번호가 없는 기존 사용자는 **비밀번호 설정**을 누릅니다. 임시 비밀번호는 별도의 안전한 경로로 전달하세요. 첫 로그인에서 새 비밀번호를 정해야 합니다. 재설정하면 해당 사용자의 기존 세션이 종료됩니다.
- **Google 로그인**에서는 이메일로 초대하고 비밀번호 입력란은 숨깁니다. 자체 로그인은 차단되며 일반 사용자의 기존 비밀번호 해시는 유지됩니다. Google에 관리자 이메일로 로그인할 수 있는지 먼저 확인하세요. 등록한 보안 비밀번호는 다시 표시되지 않습니다. 클라이언트 ID를 그대로 두고 비밀번호 칸을 비우면 저장된 값을 유지합니다.
- 대시보드에 저장한 OAuth 설정이 배포 환경 변수보다 우선합니다. `SESSION_SECRET`에서 파생한 키로 보안 비밀번호를 암호화합니다. 키를 교체하기 전 복구 가능한 백업과 OAuth 재등록 방법을 준비하세요. 기존 환경 변수 설정으로 돌아가려면 로그인 방식에서 **저장된 인증 정보를 삭제하고 배포 설정 사용**을 선택합니다.

## Cloudflare Workers

Cloudflare 계정에서 사용할 Worker 이름과 D1 데이터베이스를 준비하세요. `worker/wrangler.jsonc`의 `database_id`를 생성한 D1의 ID로 바꾸고, 여러 계정을 사용하는 경우 `account_id`도 지정하세요. 바인딩 이름은 `DB`, `ASSETS`, `DOCUMENT_ROOMS`, `ATTACHMENTS`를 유지하고 D1 이름을 바꾸면 `worker/package.json`과 `scripts/check-worker.sh`의 대상도 맞춥니다.

첨부파일은 기본적으로 파일마다 별도의 Durable Object에 저장합니다. **이미 R2를 쓰고 있다면 배포 전에** `r2_buckets` 설정의 주석을 해제하고 기존 버킷을 `BUCKET`에 연결하세요. 이 바인딩이 있으면 업로드와 다운로드 모두 R2를 사용합니다. 저장소를 변경해도 기존 파일은 자동으로 이동하지 않습니다.

```sh
npm --prefix self-host ci
npm --prefix client ci
npm --prefix worker ci
npm --prefix client run build
./scripts/check-worker.sh
```

이 검사는 임시 로컬 D1을 사용합니다. 두 사용자와 공유 링크 방문자의 실시간 편집을 검증하려면 아래 명령도 실행하세요.

```sh
(cd self-host && npx playwright install chromium)
./scripts/check-worker.sh --collaboration
```

문서마다 `DocumentRoom`이 연결을 관리합니다. 문서 본문과 Yjs 동기화 상태를 D1에 함께 저장하므로 기존 설치를 업데이트할 때는 D1 마이그레이션 `0069_live_documents.sql`을 먼저 적용하세요. `worker/wrangler.jsonc`의 [Durable Objects 마이그레이션](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)은 Worker 배포 시 적용됩니다.

자체 로그인을 운영에서 사용하기 전 [Workers CPU 한도](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)와 실제 배포에서의 로그인 부하를 확인하세요. 비밀번호 해싱은 CPU를 사용하며 무료 플랜의 요청당 10ms 한도 내 동작을 보장하지 않습니다.

### 처음 배포할 때 업데이트 연결하기

Cloudflare에 로그인하고 **Quilt가 배포될 계정**에 한정한 [API 토큰](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/) 하나를 준비하세요. 계정 권한은 **Workers Scripts → Edit**입니다. 이 권한은 계정의 다른 Worker에도 적용될 수 있으므로 전용 계정을 권장합니다. D1 마이그레이션은 첫 설치 때 Wrangler 로그인 권한으로 실행하고, 이후에는 연결된 D1에서 실행합니다.

아래 명령은 실제 계정의 D1과 Worker를 변경합니다. 새 설치라면 관리자만 접근할 수 있게 제한하고 충분히 긴 임의의 `SESSION_SECRET`을 등록하세요. **이미 운영 중인 설치는 기존 세션 키를 유지하세요.**

```sh
cd worker
npx wrangler login
npx wrangler secret put SESSION_SECRET  # 새 설치에서만 실행
npm run deploy:connected
```

배포 대상이 맞는지 확인하고 토큰을 한 번 입력합니다. 터미널에서는 입력이 표시되지 않습니다. Quilt가 D1 마이그레이션을 적용하고 Worker를 배포하면서 계정, Worker 이름과 토큰을 Worker secret `QUILT_CLOUDFLARE`에 등록합니다. GitHub 저장소나 GitHub 토큰은 필요 없습니다. Google 로그인 사용 시 배포 주소의 `/api/auth/google/callback`을 등록하세요.

기존 Workers 설치는 이 기능이 포함된 버전으로 소스와 클라이언트 빌드를 갱신하고, 기존 설정 파일과 바인딩을 유지한 채 `npm run deploy:connected`를 한 번 실행하세요. 토큰을 교체할 때도 같은 명령을 사용합니다. 수동 배포만 원한다면 토큰 등록을 생략하고 `npm run migrate:remote`와 `npm run deploy`를 사용하세요.

## 서버 업데이트

관리자로 접속하면 Quilt가 새 정식 릴리스를 확인합니다. 화면을 열어 둔 동안 5분마다 다시 확인합니다. 알림에서 버전과 릴리스 노트를 확인한 다음 **서버 업데이트**를 한 번 누르세요. 작업이 끝나면 **새로고침**을 누릅니다. **나중에**를 누르면 해당 탭에서는 같은 버전의 알림을 숨깁니다. **관리자 → 서버 업데이트**에서도 언제든 확인할 수 있습니다.

Docker는 설치 파일을 검증하고 서버를 잠시 중지한 뒤 데이터를 백업합니다. 새 서버가 시작되지 않으면 이전 버전과 데이터베이스로 돌아갑니다.

**v1.0.0에서 처음 업데이트할 때**는 관리자 페이지의 **서버 업데이트**를 이용하세요. 자동 알림은 v1.0.1부터 포함됩니다. 업데이트 메뉴가 없는 이전 Docker 설치는 새 소스를 받은 뒤 처음 한 번만 `docker compose up -d --build`를 실행하세요.

<details>
<summary>Docker 업데이트 저장소와 백업 위치</summary>

기본 저장소는 `aodjo/Quilt`입니다. 자체 배포판을 쓰면 신뢰하는 공개 저장소를 `.env`에 `QUILT_UPDATE_REPOSITORY=소유자/저장소`로 지정하세요. 값을 비우면 서버 업데이트가 꺼집니다. 저장소를 변경하면 컨테이너를 다시 생성하세요.

자동 백업은 같은 볼륨의 `/data/.quilt-updates/backup-*`에 남습니다. 백업 공간을 확인하고 오래된 백업은 별도로 보관하세요. 서버 업데이트는 앱과 마이그레이션을 교체합니다. Node.js나 기본 이미지 변경에는 Docker 이미지를 다시 빌드해야 합니다.

</details>

<details>
<summary>Cloudflare Workers 업데이트 동작</summary>

관리자가 업데이트를 누르면 1분 주기 작업이 승인한 정식 버전과 SHA-256 해시를 다시 확인합니다. `quilt-worker.bin`에서 정적 파일을 업로드하고 누락된 D1 마이그레이션을 적용한 뒤 기존 Worker를 교체합니다. 브라우저를 닫아도 계속됩니다. 기본 Cron 설정을 유지하세요.

Cloudflare 배포 한도나 토큰 만료로 실패하면 관리자 화면에서 재시도할 수 있습니다. 이미 적용한 D1 마이그레이션은 자동으로 되돌리지 않으므로 백업과 복구 지점을 확인하세요. 무료 플랜에서는 CPU 한도로 업데이트가 중단될 수 있습니다.

</details>

<details>
<summary>선택 사항 · 기존 GitHub Actions 배포 유지하기</summary>

기존 GitHub Actions 연결을 사용하는 경우 아래 방법도 지원합니다. `QUILT_CLOUDFLARE`가 설정되어 있으면 직접 배포가 우선합니다.

1. 운영자 소유의 GitHub 저장소 `main`에 v1.0.1 이상의 Quilt 코드와 워크플로를 준비하세요. Actions를 활성화하고 `worker/wrangler.jsonc`에 기존 Worker 이름, D1, R2 등 실제 바인딩을 유지하세요. 이 설정은 업데이트 시에도 사용됩니다.
2. 해당 저장소의 GitHub Actions `production` 환경에 `CLOUDFLARE_API_TOKEN`을 등록하세요. 기존 Workers 설치는 이 버전을 처음 한 번 직접 배포하세요.
3. `worker` 디렉터리에서 다음 값을 Worker secret으로 등록하세요.

```sh
npx wrangler secret put QUILT_UPDATE_REPOSITORY
npx wrangler secret put QUILT_UPDATE_TOKEN
npx wrangler secret put QUILT_UPDATE_SOURCE
```

- `QUILT_UPDATE_REPOSITORY`는 **운영자 소유 배포 저장소**의 `소유자/저장소`입니다.
- `QUILT_UPDATE_TOKEN`은 위 배포 저장소에만 Actions 읽기·쓰기와 Contents 읽기가 허용된 [GitHub 토큰](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)입니다.
- `QUILT_UPDATE_SOURCE`에 `aodjo/Quilt`를 입력하면 공식 릴리스를 확인합니다. 생략하면 기존처럼 운영자 저장소에서 정식 릴리스를 찾아 해당 태그의 `deploy.yml`을 실행합니다.

공식 릴리스를 선택하면 서버 업데이트 버튼이 운영자 저장소의 `main`에서 `deploy.yml`을 실행합니다. 선택한 공식 태그의 커밋으로 CI를 실행한 뒤 운영자의 설정으로 D1 마이그레이션과 Worker 배포를 진행합니다. D1은 자동 복구되지 않으므로 배포 전에 백업을 확인하세요.

</details>

<details>
<summary>릴리스 발행자용 안내</summary>

공식 저장소의 `main`에 병합하면 **Publish Quilt release**가 실행됩니다. `client/package.json`이 최신 정식 태그보다 높으면 지정한 버전을 사용하고, 그대로면 패치 번호를 자동으로 올립니다. 자동 증가에는 GitHub Actions의 `main` 쓰기 권한이 필요합니다.

CI가 통과하면 검증한 커밋에 버전 태그를 붙이고 검증한 Docker용 `quilt-node24.json.gz`와 Workers용 `quilt-worker.bin`을 GitHub 정식 릴리스에 첨부합니다. 발행 자체는 설치 서버를 변경하지 않습니다. 실패 후에는 최신 `main`에서 같은 워크플로를 다시 실행할 수 있습니다. 자체 배포판도 발행하려면 저장소 Actions 변수 `QUILT_PUBLISH_RELEASES`를 `true`로 설정하세요.

</details>

## 수동 백업과 복구

- Docker는 컨테이너를 중지하고 `/data` 전체를 백업합니다. SQLite 본체와 WAL, 첨부파일, 자동 생성된 세션 키가 포함되므로 백업 파일도 비밀값처럼 보호하세요. 직접 설정한 `.env`와 `SESSION_SECRET`은 별도로 보관하세요. `docker compose down -v`는 영구 볼륨도 삭제하므로 업데이트에 사용하지 않습니다.
- Worker 배포 전에는 D1 복구 지점과 이전 배포 버전을 기록하고 첨부파일 저장소의 복구 방법을 확인합니다. D1 복구 범위에는 Durable Objects와 R2의 파일이 포함되지 않습니다.

```sh
mkdir -p -m 700 ../quilt-backups
docker compose stop quilt
docker compose run --rm --no-deps --user root -v "$PWD/../quilt-backups:/backup" quilt \
  tar -czf "/backup/quilt-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .
docker compose up -d --build
```

공개 프로필로 실행 중이면 마지막 명령에 `docker compose --profile public up -d --build`를 사용하세요. 컨테이너를 교체해도 같은 볼륨의 계정과 문서, 자동 생성된 키를 유지합니다.

Docker 복구 시 이전 버전의 소스와 설정을 준비하고 별도 Compose 프로젝트의 빈 볼륨에 백업을 풉니다. 기존 볼륨은 정상 동작을 확인할 때까지 유지하세요. 원본과 동일한 포트를 쓰므로 이전 서버는 중지합니다.

```sh
docker compose -p quilt-restore run --rm --no-deps --user root \
  -v "$PWD/../quilt-backups:/backup:ro" quilt tar -xzf /backup/선택한백업.tar.gz -C /data
docker compose -p quilt-restore up -d --build
```

복구 후 로그인, 문서 본문, 첨부파일, 게시 링크를 확인합니다. 실제 서비스를 열기 전에 별도 환경에서 복구를 연습하세요.

## 라이선스

Quilt는 [GNU Affero General Public License 버전 3 (`AGPL-3.0-only`)](LICENSE)으로 배포합니다. 개인과 기업 모두 무료로 직접 설치해 사용할 수 있습니다.

Quilt를 수정해 네트워크로 제공할 경우, 모든 원격 사용자가 해당 버전의 소스 코드를 무료로 받을 수 있도록 눈에 잘 띄는 곳에 다운로드 방법을 안내해야 합니다. 자세한 내용은 [라이선스 제13조](LICENSE#L540-L550)를 참고하세요.

함께 배포하는 외부 라이브러리와 글꼴에는 각각의 라이선스가 적용됩니다.
