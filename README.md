# 책 (Chaek)

오픈소스 대학 교재 플랫폼

## Setup

```bash
# 1. Copy environment variables
cp .env.example .env

# 2. Edit .env with your GitHub OAuth credentials

# 3. Fetch the pinned shared glossary before building
git submodule update --init chaek-org-translation-glossary

# 4. Start with Docker Compose (includes PostgreSQL)
docker compose up -d
```

## 영문 교재의 한국어 번역

교재의 `book.json`에 지정된 `root` 아래에 한국어 번역본을 둔다. `root`를 생략한 교재는 저장소 최상위에서 시작한다.

| 원문 | 저자가 제공하는 번역본 |
|---|---|
| `README.md` | `translations/ko/README.md` |
| `chapters/chapter10.md` | `translations/ko/chapters/chapter10.md` |

기존 주소에서 한국어를 선택하면 해당 페이지의 저자 번역본을 먼저 읽는다. 파일이 없거나 비어 있으면 저장된 자동번역을 표시한다. 둘 다 없으면 영어 원문을 표시한다. 저자 번역본은 자동번역 캐시에 저장하지 않는다. 영어 원문을 바꿀 때 저자가 번역본도 함께 검토한다.

번역본에는 원문과 같은 상대 경로로 그림과 링크를 넣는다. `SUMMARY.md`에는 원문만 등록한다. 목차와 책 제목은 기존 자동번역을 사용한다. 이 기능은 웹 본문에 적용하며 PDF와 한국어 원서의 영어 번역 절차는 그대로 둔다.

[공용 용어집](https://github.com/chaek-union/chaek-org-translation-glossary)의 세 열짜리 소분류 파일은 새 영한 자동번역에 적용한다. `translate`는 지정 표기, `keep`은 원문 표기를 쓴다. 여러 표제어가 겹치면 긴 구를 먼저 찾는다. 용어집을 갱신할 때는 검토한 커밋으로 서브모듈을 갱신하고 다시 빌드한다. 이미 저장된 페이지는 기존 캐시 정책에 따라 원문이 바뀌거나 캐시를 지우고 다시 번역할 때 새 표기를 적용한다.

Node.js 24에서 서브모듈과 의존성을 설치한 뒤 `node --test tests/translation.mjs`로 외부 번역 서버 없이 표시 순서와 용어 처리를 시험할 수 있다.

## Development

### Local Development
```bash
npm install
npm run dev
```

### Docker Development (with hot reload)
```bash
docker compose -f compose.dev.yml up
```

Source code changes will be reflected in real-time.

## GitHub OAuth Setup

1. Create GitHub OAuth App at https://github.com/settings/developers
2. Set callback URL: `http://localhost:5173/auth/callback/github`
3. Add credentials to `.env`

## Webhook

Set webhook URL in your `chaek-union` repositories:
- URL: `https://chaek.org/api/webhook`
- Event: Push

## License

MIT
