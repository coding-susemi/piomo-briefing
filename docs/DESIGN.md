# OMO 상황판 · 프로젝트 중심 설계

**W1 · DESIGN_HUB v5.0 · Steps 1–4 · BEFORE 고정.** 이 문서는 이후 구현의 기준이다. 새 화면의 동작·접근성·개선 여부는 아직 검증되지 않았다. 기준은 기존 `src/page/tokens.css`와 제품 구성요소이며, 생성된 화면은 비교용으로만 쓴다.

## 1. Atmosphere & Identity · 의도와 5-line brief

1. **Surface** — 여러 프로젝트를 운영하는 소유자가 홈에서 내 답과 막힌 일을 먼저 찾고, 담당 세션이 근거·수정·확인을 같은 프로젝트에서 이어 간다.
2. **Keep** — 작은 레일, 접히는 사이드바, 원래 대화와 결정 기록, 로컬 스냅샷, 사용자 설정, 밝은/어두운 시스템 테마.
3. **Change** — 카드 전문 대신 프로젝트별 한 행. 상태와 다음 행동을 먼저, 근거 시각과 담당자를 그 옆에 둔다. 세부 내용은 한 번 열어 본다.
4. **Reference disposition** — 기존 OMO 상황판의 위계와 도구를 채택하고 밀도·줄높이만 조정한다. 장식용 통계 타일, 대형 배너, 중복 배지, 그라디언트와 외부 템플릿은 제외한다.
5. **Verification owner** — 구현 담당자가 각 단계의 동일 빌드에 대해 측정·캡처한다. 독립 A/B 검토자가 판정하고 소유자가 시안·자산 채택을 결정한다.

### 화면별 5항 브리프

| Surface | Keep | Change: 첫 행동 | Reference disposition | Verification owner |
|---|---|---|---|---|
| Home · 홈 | 결정, 막힘, 증거, 다음 단계 | 대표 사유에서 해당 프로젝트 열기 | `view.js`의 펼친 대기 카드를 행과 수신함 링크로 변경 | P0/P1 · 순서와 첫 화면 좌표 |
| Filters · 걸러 보기 | 숨은 승인 건수 | 조건 한 번 선택 | `shell.js`의 선택 상태 채택, 중복 행 제외 | P1 · 겹치는 조건/초기화 |
| Triage · 도리 미분류함 | 원본과 분류 사유 | 프로젝트·담당자 연결 | 수신함 서랍 채택, 폴더명 자동 연결 제외 | P0 · 충돌/재연결 |
| lookupId · 조회 ID로 열기 | 일관된 검색 입력 | 12자 ID로 열기 | 기존 검색바에 별도 명시적 제출, 자동 탐색 제외 | P1 · 오류 비노출/복귀 |
| Project Hub · 프로젝트 | 원본 대화·결정·사무실 동선 | 선택한 단계 또는 결정을 열기 | 대화 탭 문법 채택, 전체 탭 내용 동시 표시 제외 | P0/P1 · 왕복과 읽기 전용 |
| VL-chat · 화면 피드백 | 이미지와 좌표·메모 관계 | 가림 확인 후 피드백 보내기 | 기존 주석 번호 채택, 전송·해결·사람 확인 구분 | P0/P1 · 가림 픽셀/핀 수명 |
| Lesson Inbox · 교훈 후보함 | 메멘토 원본과 근거 | 근거 열기 | 카드 표·역링크 채택, 자동 등록 제외 | P2 · 철회/복구/인용 |

### 근거와 우선순위

| 관찰 축 | Adopt / Modify / Exclude | 확인 근거 (BEFORE 파일은 §4 참조) |
|---|---|---|
| 위계 | 왼쪽 탐색 유지 / 대기 전문을 접고 상태·다음 행동 우선 / 요약 타일 제외 | `Home-1440x900-light.png`, `view.js:662–708` |
| 글자 | 시스템 한글과 굵기 유지 / 짧은 고정 줄높이를 상대값으로 / 외부 폰트 제외 | `Home-360x800-dark.png`, `page.css:20–21,82` |
| 간격 | 4단위 토큰 유지 / 본문 안쪽 여백 보완 / 카드 중첩 제외 | `shell.css:41–50,324–350`, `Rail-390x844-light.png` |
| 상태 | 탭 선택·경고 유지 / 로딩·미확인·오프라인 구분 / 실패를 빈 목록으로 표현하지 않음 | `Convo-1440x900-dark.png`, `Memento-390x844-light.png` |
| 자산 | Lucide·기존 자산 보존 / 핀을 접근 가능한 컨트롤로 / 실화면을 PNG 한 장으로 대체하지 않음 | `icons.js:12`, `annotate.js:209–211`, §7 |

실행 순위: 제품 토큰과 위 증거 → 로컬 `ui-ux-db` v2 단일 후보(`Korean project management dashboard compact accessible row table Notion muted neutral`, density 7, variance 5, motion 3, CSS) → Stitch → 내부 참고 규칙. 후보의 4/8/16/24 간격은 기존 척도와 일치한다. 후보의 민트 배경·새 글꼴보다 제품의 중성 바탕과 `--font-ui`가 우선이다.

## 2. Color · 한 토큰 계층

`src/page/tokens.css`를 가장 먼저 읽는다. `color-scheme: light dark`와 `light-dark()`가 시스템 테마를 따른다. 새 테마 스위치나 임의 색상 리터럴을 추가하지 않는다.

| 역할 | Light / Dark에서 공유하는 토큰 | 사용 |
|---|---|---|
| 면 | `--c-rail`, `--c-side`, `--c-main`, `--c-elev`, `--c-pop`, `--c-sunk` | 레일, 목록, 작업면, 카드, 서랍, 비교 배경 |
| 잉크·선 | `--c-fg`, `--c-fg-2`, `--c-fg-3`, `--c-line`, `--c-line-strong`, `--ctl-edge` | 제목·본문, 보조 정보, 시각, 구분선, 입력 경계 |
| 제어 | `--c-primary` / `--c-on-primary`, `--c-accent`, `--fill-hover`, `--fill-sel`, `--fill-press` | 한 문맥에 진한 주 동작 하나. 파랑은 링크·초점만. 선택·누름은 중성 채움 |
| 상태 | `--c-amber`, `--c-red`, `--c-teal`, `--c-green`, `--c-gray` 및 대응 `-tint` | 결정 대기, 막힘·오류, 진행, 확인, 미확인. 색만으로 표현하지 않고 상태명을 병기 |
| 로드맵 | `--rm-ready`, `--rm-running`, `--rm-decision`, `--rm-blocked`, `--rm-done` | 기존 칸반에서만 사용. 일반 버튼·제목에 전용하지 않음 |

## 3. Typography · 세 단계 이내

| 단계 | 토큰 | 600px 이상 / 599px 이하 | 용도 |
|---|---|---|---|
| 제목 | `--fs-xl`, `--fw-semibold` | 20 / 22px | 현재 프로젝트 또는 화면 이름 하나 |
| 본문 | `--fs-base`, `--fw-regular` 또는 `--fw-semibold` | 14 / 17px | 사유·다음 행동·섹션 제목·버튼 |
| 메타 | `--fs-sm`, `--fw-medium` | 12 / 15px | 담당자·시각·건수·버전 |

`--font-ui`(Segoe UI Variable Text, Segoe UI, Malgun Gothic, Apple SD Gothic Neo, system-ui), `--font-mono`는 ID와 코드에만 쓴다. 수치는 tabular-nums. 가중치는 400/500/600. 한글은 `--lh` 1.5, **line-height>=1.35x**를 실제 글자별로 확인한다. 조사·숫자·단위를 함께 읽히게 하고 긴 경로·깨지지 않는 단어는 칸 안에서 줄바꿈한다. 요약은 한 줄 우선, 상세에서 전문 제공. 확대 시 필수 정보는 다음 줄로 넘기며 버튼 문구는 한 줄로 두고 버튼 그룹을 재배치한다.

## 4. Spacing & Layout · Step 3→4 pre-coding gate

**Budget declaration — Dashboard + Compact Tabbed.** 프로젝트 목록은 정보 밀도 높은 표, 상세는 한 번에 한 패널이다. 채워진 Dashboard의 실데이터 세로 합집합은 뷰포트의 60% 이상을 목표로 한다. 실제 데이터가 적으면 빈 공간을 장식으로 채우지 않는다. 설정용 탭 권장 수와 달리 Hub는 명시된 프로젝트 경로 **5개**를 모두 유지한다. 헤더와 탭은 남고 선택한 본문만 세로로 스크롤한다.

- 기본 간격 `--sp-1/2/3/4/5/6/8/12` = 4/8/12/16/20/24/32/48px. 그룹 사이를 내부 간격의 두 배 이상으로 한다. 정보 행은 `--row-h` 32px부터, 줄바꿈 시 자동 확장한다.
- **360x800 @ 1.3x**: 세로 10–14dp(블록 간·서랍 헤더·하단 행동 앞 `--sp-3` 12), 가로 16dp(`--sp-4`, 작업면 양쪽). 웹에서는 CSS px로 측정한다. `pointer>=24px` 양축(`--sp-6`), `touch>=44px` 양축(`--hit`), 인접 터치 기본 간격 `--sp-2` 8px. 외곽·잉크·히트 영역을 따로 재며 서로 또는 본문과 겹치지 않는다.
- `100dvh` 안에서 상하 안전영역은 셸이 한 번만 소유한다. `--rail-w` 56px, 사이드바 기본 260px, 탭바 `--bar-h` 44px. 900px 미만은 사이드바를 오버레이로 열고 닫은 뒤 호출자에 초점을 돌린다. 높이와 너비가 줄어드는 자식의 최소 크기는 0. 페이지 자체의 가로 스크롤은 0.
- 밀도·색·타입은 §§2–4, 동작은 §6 한 종류만. 390×844, 1024×768, 1440×900 양 테마와 360×800 확대에서 IME·키보드·길어진 한글을 확인한다.

### BEFORE lock · 기존 제품만

UI 수정 전 W1 `git rev-parse HEAD` = **`7f719753cd5c3b00c0bfc7fb1ab67c3c8f0a750f`**. 설치본 재배포 없이 해당 커밋의 실제 `pageHtml`을 사용했다. `node scripts/qa-overhaul-baseline.mjs --out <fresh-directory>`로만 새로 캡처한다. 원본은 덮어쓰지 않는다.

- 보관 위치: `<repo>/.omo/evidence/ulw/01a2bdfe-be51-74d2-916c-fa2b2c4270a9/a1/baseline-before/manifest.json` (SHA-256 `0410d9860980bcd4ecb2878319ff0aa84f7bcfdb023a042872439c9eb499ca6d`). 같은 폴더의 `{surface}-{width}x{height}-{theme}.png` 40장.
- Seed `test/fixtures/view-model-board.json` SHA-256 `dc9a6a8b01f3aeca1130cf95c64c8e67e81ecd84e9d69fa2d744f28f313db4f4`, `seq=12`, `Date.now=1792204200000`. 실제 렌더러 + 시드 데이터, `file://index.html`, 읽기 전용, 저장소 초기화, DPR 1, 문서·본문·목록 스크롤 0, 동작 줄이기. **실서비스나 현재 사용자 데이터 아님**.
- 각 상태별 390×844 / 1024×768 / 1440×900, 1× + 360×800, 1.3× 각각 light/dark. 600 미만 모바일·터치 모사. 360에서 루트 130%와 고정 `--fs-*`만 1.3배: 실측 body 17→22.1px, line-height 33.15px. 모든 줄을 강제로 늘리는 보정은 하지 않는다.
- 동일 `(case, state, viewport, DPR, scroll, theme, seed)`와 같은 축척·전송 방식으로 AFTER를 촬영한다. 새로 바뀐 **기존** 상태는 해당 기준 커밋에서 양쪽을 다시 촬영하지 않으면 `UNMATCHED / INCOMPLETE`. 이후 단계가 다른 배포본을 수정하면 그 최신 배포본도 변경 전에 새로 고정한다. 시안은 절대 HB3 분모가 아니다.

### Layout: 화면별 스크롤 책임

아래 선택자는 기존 셸 또는 구현할 영역의 계약이다. 같은 위치에 두 개의 세로 스크롤을 겹치지 않는다.

| Layout: screen — problem → pattern | Scroll owner | Anti-patterns |
|---|---|---|
| Layout: Home — 탐색 중에도 목록 기준 유지 → [fixed-sidenav-shell](https://github.com/changeroa/StyleGallery/blob/main/patterns/viewport-shell/fixed-sidenav-shell.md) | `#main`과 별도 탐색 `.sh-scroll` | 문서 전체 스크롤, 첫 행 앞 대형 요약 |
| Layout: Filters — 조건과 수를 가까이 → [cluster](https://github.com/changeroa/StyleGallery/blob/main/patterns/in-line-grouping/cluster.md) | `#main` 내 줄바꿈, 별도 스크롤 없음 | 가로로 잘린 초기화, 적용 버튼 추가 |
| Layout: Triage — 원본과 연결 대상 확인 → [list-detail](https://github.com/changeroa/StyleGallery/blob/main/patterns/split-sidebar/list-detail.md) | `[data-triage-body]`, 배경 비활성 | 이중 서랍, 가린 입력란 |
| Layout: lookupId — 헤더에 입력과 제출 유지 → [cluster](https://github.com/changeroa/StyleGallery/blob/main/patterns/in-line-grouping/cluster.md) | `#main`, 좁으면 한 줄씩 배치 | 입력 중 이동, 헤더 밖 오류 |
| Layout: 5-tab Hub — 현재 위치 고정 → [scroll-body-shell](https://github.com/changeroa/StyleGallery/blob/main/patterns/viewport-shell/scroll-body-shell.md) | `[data-hub] [role=tabpanel]` 활성 패널만, `#main` 중복 스크롤 해제 | 탭마다 다른 셸, 다섯 본문 동시 노출 |
| Layout: VL-chat — 캔버스와 핀 목록 대조 → [switcher](https://github.com/changeroa/StyleGallery/blob/main/patterns/split-sidebar/switcher.md) | `[data-feedback-body]`, 넓으면 좌우, 좁으면 위아래 | 핀 좌표를 여백에 고정, 본문 위 버튼 겹침 |
| Layout: Lesson Inbox — 근거와 후보 왕복 → [list-detail](https://github.com/changeroa/StyleGallery/blob/main/patterns/split-sidebar/list-detail.md) | 지식 탭의 `[role=tabpanel]`, 좁으면 같은 면에서 상세로 이동 | 목록 위치 소실, 카드 속 카드 |

## 5. Components · 공유 목록, 필요한 내용과 상태

**One surface & shared consumers.** 한 번에 한 화면만 고친다. 아래 비공개 렌더러는 복제하지 말고 먼저 공유 함수로 승격해 기존·신규 소비자에 함께 연결한다. 이 표는 구현 계획이며 아직 존재하지 않는 공용 API를 가정하지 않는다.

| 역할 | 제품 원형 (`src/page/`) | 모양·상태와 함께 회귀 검증할 소비자 |
|---|---|---|
| Search / discovery | `shell.js:888` `sideFrame`, `.sh-srch`, `.sh-q` (`shell.css:124–130`) | 현재 26px 입력/6px 모서리·검색 아이콘·초점선. 공통화 시 `--ctl-h`, `--hit`, `--r-md` 한 규칙. 대화·닫힌 창·조회 ID |
| Filter chip | `shell.js:879` `chipsHtml`, `.sh-chip` | `--r-md` 8, `--hair`, 선택 `--fill-sel` + `aria-pressed`. 대화·홈·지식. 상태 라벨은 비대화형 `.chip` |
| Section header | `view.js:676`, `convo-view.js:247` `header` | `.pagehead`, `.home-h1`, `.sumline`, §3 제목·시각·후행 행동. 홈·대화·로드맵·프로젝트 |
| Row / content card | `view.js:621` `sessionRow`, `:511` `card`, `BriefView.kit` | 행 `--r-md`, 카드 `--r-lg`/`--hair`, 내부 `--sp-2/3`. `decisionCard`, `answerBox`, `truthChip`, `copyBtn` 유지. 홈·대화·허브·담당자 |
| Navigation / tabs | `shell.js:840–912` `rail`, `tabs`, `skeleton`; `convo-view.js:285` `.stabs .st` | 하나의 레일과 탭 셸. `--rail-btn`, `--bar-h`, `aria-selected` + `aria-controls`. 모든 화면. 별도 하단 바 없음 |
| Annotation / evidence | `annotate.js:158,209–211`, `cards-view.js:72–83` | 기존 주석 트레이·번호 의미, 표 셀과 메멘토 상태 칩. 핀 선택은 DOM 버튼으로 공유, 메멘토·결과·지식 역링크 |
| Theme / icons | `tokens.css:1–202`, `icons.js:12` `BriefIcons.icon` | 모든 화면. 토큰만 사용하고 다른 글꼴·아이콘 세트를 추가하지 않음 |

### State · 공통 규칙

| State / 조건 | 보이는 것·다음 행동 | 요청과 종료 조건 | 금지 |
|---|---|---|---|
| 최초 읽기 / unknown | 자리 유지, 1초 뒤 진행 표시 | 대상별 읽기 1회 → 응답 또는 기한 | 0건·빈 목록 추정 |
| 읽기 실패 / 만료 | 대상 옆 `읽지 못했습니다` · `다시 읽기` | 명시적 재시도만, 이전 유효값은 시각과 함께 구분 | 실패를 최신·빈 상태로 표시 |
| 정상 0건 / 로드됨 | 해당 표의 빈 안내 또는 실제 항목과 행동 | 선택·갱신 → 같은 대상이면 입력·초점·위치 유지 | 오래된 경고·스피너 잔류 |
| 쓰는 중 / 중복 | 기존 입력과 잠긴 행동, 중복이면 기존 항목 열기 | 대상별 1회 → 성공·실패·기한. 취소/끊김은 결과 재조회 | 두 번 전송·취소를 성공으로 추정 |
| 쓰기 실패 / 충돌 | 값 보존, 필드 옆 사유·다시 시도 또는 최신 비교 | 실패한 대상만 재시도, 성공 시 행·수·버튼 함께 갱신 | 전체 롤백·무응답 자동 재전송 |
| 오프라인 / 공개 / 기능 꺼짐 | 읽기 전용과 가능한 복귀 동선 | 로컬 자료만, 재연결 후 상태 대조 | `file://`에서 HTTP·SSE·쓰기, 비공개 내용 표시 |
| 전환 / 재진입 | 원래 선택·핀·필터·초점·스크롤 복원 | `navEpoch`와 대상·세대·버전 일치 시에만 반영 | 늦은 응답이 새 프로젝트를 바꿈 |

### State: Home / filters / triage / lookupId

| State / 조건 | 필수 표시와 행동 | 요청·복귀 / 하지 않을 일 |
|---|---|---|
| Home · 3/6개 프로젝트 | 프로젝트별 한 행: 상태, 프로젝트, 대표 사유와 다음 행동, 담당자, 근거 시각, 단계별 완료/전체. `내 답 필요` → `막힘` → `검토 요청` → `확인 필요` → `진행 중` → `완료·보관` | `projectId` 기준, 대화·작업자 접기. 대표 사유에서 대상 열기. 완료·오래됨은 접어도 접근 가능. 동명·동폴더·닫힌 세션 병합 금지 |
| Home · 답과 막힘 동시 | `내 답 필요` 한 행에 막힌 이유와 `수신함 열기` 유지 | 양쪽 조건에 포함. 첫 막힘의 top은 1440×900에서 900 미만, 390×844에서 844 미만. 대기 전문 선행 금지 |
| Home · 오래됨/시계/오류 | 마지막 활동 6시간 초과 `오래됨`, 투영 TTL 60초, 미래 60초 초과 `확인 필요`, 읽기 실패는 별도 안내 | `다시 읽기`. 시각은 보고 근거 기준, 1시간 또는 파일 수정 시각 사용 금지 |
| Home · 분모 없음/빈 목록 | `미집계` / `작업 없음` / `계획 미작성` 구분. 0개면 `아직 보고 없음`과 첫 보고 안내 | 단계 안에서 중복 작업·제외 항목을 제거. 이종 단계 % 평균 금지 |
| Filters · 기본/선택 | `답 필요`, `막힘`, `검토 대기`, `전체` 각각 건수. 선택은 한 번에 즉시 적용 | 로컬 독립 플래그, 전체 승인 수 보존. `전체`로 복귀, 이전 행 초점 회복 |
| Filters · 결과 없음 | `조건에 맞는 프로젝트가 없습니다`와 선택 조건, `필터 초기화` | 초기화하면 전체. 숨긴 승인 수를 0으로 바꾸지 않음 |
| Triage · 미분류/없음 | `도리 미분류함` 건수, 연결 안 된 이유, `프로젝트`, `담당자`, `연결하기`. 0건은 `미분류 항목이 없습니다` | `routeState: triage`만. 양쪽 확인 전 쓰기 불가. 제목·폴더 기반 자동 배정 금지 |
| Triage · 연결/충돌 | 1회 잠금, 성공 시 해당 행 이동. 충돌 시 값과 원본 유지, `다시 확인` | `/projects/registry`에서 재검증 후 반영. 닫기는 원래 호출자로, 재연결 실패는 원래 큐에 유지 |
| lookupId · 입력/형식 오류 | 홈·허브 헤더 `조회 ID로 열기`, `조회 ID` 레이블, `12자를 입력하세요`, `열기` | Crockford Base32 12자만 명시적으로 제출. 붙여넣기와 Enter 지원, IME 조합 중 제출 금지. ID 자체는 권한 아님 |
| lookupId · 유효/과거 | 열기 전 12자 ID 표시. 대상을 찾아 부모 펼치기, 가리는 조건 임시 해제, 원래 세션·버전·핀으로 초점 이동 | HTTP `/l/{lookupId}` 또는 `/board/resolve/{lookupId}.json` → `/p/{pid}/r/{rid}/v/{rev}`. `file://`는 `#/p/...` 로컬 탐색. 원래 필터·위치 저장 |
| lookupId · 연결 불가/미허용/없음 | 모바일·오프라인 `데스크톱 상황판에서 조회 ID를 입력하세요`. 403/404/410 공통 `열 수 없습니다. 조회 ID를 확인하세요` | 호출 전후 이름·경로·인증값·존재 여부 미노출. 최신판 자동 이동이나 터널 연결 금지 |

### State: 5-tab Project Hub · 진행 · 결정 · 화면 비교 · 결과 · 지식

| State / 조건 | 필수 표시와 행동 | 요청·복귀 / 하지 않을 일 |
|---|---|---|
| 진입 / 복귀 | 왼쪽 `로드맵`과 `프로젝트`, 제목과 `조회 ID로 열기`, 선택한 탭 하나 | 로드맵 ↔ 프로젝트 ↔ 단계 ↔ 계획 ↔ 버전 ↔ 핀. 원래 세션 유지. 뒤로 가면 탭·스크롤·초점 복원 |
| 진행 | 단계, 완료/전체, `다음 행동`, `담당자`, `대화 열기`, `리드에게 메모 보내기` | 작업자 탭으로 이동. `이 작업자 관련 메모를 리드에게 보내기`는 리드에게만 전달. 공개/파일 모드에서 사적 메모와 쓰기 숨김 |
| 결정 | 대기·보류·이력, 근거, `답하기`, `보류`, `재개`, 질문창 안내 | 기존 `answerBox`와 질문 경로 유지. 승인과 읽음 분리. 원본 결정 복귀 |
| 화면 비교 · 일치 | `이전`/`현재`, 버전과 기기·테마·축척·상태. PC 좌우, 모바일 한쪽씩 `이전 보기`/`현재 보기`와 확대 | 같은 조건의 비교만 판정. 핀 목록과 방향키 이동, 선택 동기화 |
| 화면 비교 · 불일치/분리 | `참고용`과 다른 조건. `원본에서 보기` | 다른 크기·상태·시드·테마는 판정 제외. 분리된 핀을 새 그림 위에 투사하지 않음 |
| 결과 · 최신/과거/파일 없음 | 버전, `생성`, `적용`, `마지막 확인`, 누락 시 `복구 담당자`. 과거는 `읽기 전용`과 `최신 rN으로 이동` | 과거판은 실시간 갱신이 덮지 않음. 접근 허용된 원래 이미지 확인. 없는 판을 최신으로 바꾸지 않음 |
| 지식 · 근거/없음 | `교훈 후보함`, `근거 열기`, `메멘토에서 보기` 또는 §5 후보함 상태 | 역링크 → 원본 보고·핀. Back으로 같은 후보 위치 복귀 |
| 사무실 이전 / 롤백 | 설정·별칭·개인정보 및 위 대화·메모·결정 기능 유지 후에만 `사무실` 기본 숨김. `관리` 아래 `프로필·에이전트`, `설정` | 저장된 `storedOfficeView`와 현재 표시 분리. 설정과 기존 `/office`, `#office` 동선 보존. 기록 삭제 금지 |

### State: VL-chat · 이미지 핀 피드백

| State / 조건 | 필수 표시와 행동 | 요청·복귀 / 하지 않을 일 |
|---|---|---|
| 첨부 전 / 거부 | `화면 피드백`, `Ctrl+V로 붙여넣기`, `파일 선택`, `PNG, JPEG, WebP`와 크기 안내 | 활성 붙여넣기 이벤트나 파일 선택만. 자동 클립보드 읽기·SVG 금지. 잘못된 파일은 교체 안내 |
| 가림 / 검토 전 | `가림 영역 추가`, `가림 미리보기`, `가림 확인`, 프로젝트·담당자·`삭제 후 24시간 보관` 표시 | 방향 보정, 0개 이상 완전 불투명 단색 사각형을 실제 픽셀에 적용. 메타데이터 없는 PNG를 다시 열어 확인. 재편집 시 확인 취소. 원본·흐림·CSS 마스크 전송 금지 |
| 준비 / 핀 범위 오류 | 번호·메모, `핀 추가`, `핀 삭제`, `핀 1~3개를 지정하세요`, `피드백 보내기` | `redactionReviewed`와 PNG ≤8 MiB, 1–3개 핀일 때만 활성. 여백을 뺀 이미지 좌표 `[0,1]`. Tab·방향키·클릭, 드래그 대안 유지 |
| 전송 / 바쁨 / 재연결 | 잠긴 버튼과 초안, `상태 확인`, `다시 시도`. 저장 불가 안내 | `POST /feedback` 1회. 429는 같은 `feedbackId`로 제한 재시도. 동의해야 가린 결과만 IndexedDB 저장. 끊기면 조회 후 판단, 자동 재전송 금지 |
| 수신 / 부분 실패 | `접수됨` → `전송됨` → `수신 확인됨` 영수증. 실패 핀에만 `다시 시도` | 수신은 해결·사람 확인이 아님. 전체 재전송 금지 |
| 핀 상세 / 재개 | 각 핀 `접수` → `작업 중` → `검토 요청` → `해결`. `해결 확인`과 `재개`는 별도 행동 | 프로젝트·피드백·핀 조합으로 갱신. `humanConfirmedAt`는 명시적 확인 시만. 재개는 해당 핀의 새 차수만 |
| 캔버스 / detached / 거부 | 승인된 이미지와 번호 버튼·동일한 텍스트 목록. 분리는 원본과 현재판 대조, 거부는 `이미지를 열 수 없습니다` | 권한 확인 fetch → `createImageBitmap` → canvas, 좌표와 핀만 DOM. 비밀값·원본·blob URL 노출 또는 CSP 완화 금지 |

### State: Lesson Inbox · 지식 탭

| State / 조건 | 필수 표시와 행동 | 요청·복귀 / 하지 않을 일 |
|---|---|---|
| INDEXING / EMPTY | `색인 중`과 `검증된 후보가 없습니다` 구분 | 완료 전 0건으로 단정 금지. 검증된 결정·핀 해결만 후보로, 1건당 주장 하나 |
| 후보 / 충돌 | 조건·결론·예외·검증 시각·근거·버전, `근거 열기`, `충돌 검토` | 진행 잡담, 취소·보류, 개인정보·비밀, 원본 이미지, 미검증 OCR, 프롬프트 주입, 미검증 출처 제외. 상충 후보 자동 병합 금지 |
| 읽기 전용 / 준비 | 기본 `lessonPromotion=false`. 허용된 소유자만 `등록 준비`, `등록 확인` | `memento_capture` 인계만. 카드 직접 작성·자동 실행 금지. 연결 불가 시 읽기 유지 |
| 부분 저장 / 재확인 | `등록 확인 중`, `연결 다시 확인` | `prepared → card_written → link_written → verified`. 기존 카드·개정 유지, 실패한 연결만 복구 |
| 추천 / 사용 | 검증 조건이 맞는 최대 3개와 `Usage`(표시·인용·적용·철회), 메멘토 카드 역링크 | 대상·유효기간·버전·증거를 다시 확인. 낡은 응답 배제 |
| 철회 / 안전 중단 | `철회됨`, `소유자 확인 필요`, `등록 중단`. 7일 집계 N/D, 0분모는 `미집계` | 재개·철회 즉시 노출 차단 후 세대 갱신과 링크 무효화. 무인 카드 상태 변경 금지. 반올림 전 N×100 ≥ D×95라도 안전 오류 하나 또는 `safety.json` 판독 실패 시 중단 |

## 6. Motion & Interaction

상태 변경에만 짧은 opacity 전환 하나(`--dur` 0.15s, `--ease-out`), 동작 줄이기에서는 즉시 전환한다. 기본·hover·pressed·focus-visible·disabled·진행·실패·성공의 히트 박스는 동일하다. 포커스는 읽기 순서대로, Escape는 최상단만 닫고 Enter는 비파괴 기본 행동만 실행한다. 탭에는 방향키·Home/End·로빙 초점을 제공한다. 단축키와 뒤로 가기는 입력을 잃지 않는다.

**Symbol ban:** 의미가 충분한 한국어 버튼에 장식 문자·이모지·SVG·비트맵·캔버스 그림이나 선을 덧붙이지 않는다. 접근 가능한 이름과 툴팁이 있는 아이콘 전용 조작, 방향·펼침, 색 외에 필요한 상태나 핀 번호만 예외다.

## 7. Depth & Surface · 자산 출처

행은 구분선으로, 카드는 `--shadow-card`, 메뉴·서랍만 `--shadow-pop`. `--r-xs` 4는 상태, `--r-md` 8은 행·제어, `--r-lg` 10은 카드, `--r-xl` 12는 패널. 그림자를 겹치거나 장식 색 띠를 넣지 않는다. 승인 자산은 HB6에 따라 원형을 유지한다.

| Local file / role | Source / creator | Permission evidence | Changes | Credit location | Status |
|---|---|---|---|---|---|
| `assets/icons/lucide/` 탐색 아이콘 | Lucide 및 Feather, `src/render.mjs:1225–1230` 고정 리비전 | `assets/icons/lucide/LICENSE` ISC/MIT | 기존 인라인 스프라이트 그대로 | 페이지 스프라이트 주석과 LICENSE | 확인 |
| `--font-ui`, `--font-mono` | 사용자 OS | 설치된 시스템 폰트 참조만, 재배포 없음 | 없음 | `tokens.css` | 새 파일 없음 |
| `test/fixtures/board-assets/`·BEFORE PNG | 저장소 시드 + 실제 렌더러 | 내부 QA 전용. 외부 게시 권리 미확인 | 시드 수정 없음 | §4 manifest | 비공개 비교 전용 |
| 사무실 기존 그림·보고 첨부 | 기존 로컬 제품 / 사용자 | 기존 범위·원래 접근 권한만 | 교체·삭제·평면화 없음 | 원본 유지 | 신규 사용 없음 |
| Stitch 참조 PNG | Google Stitch · §10 | 소유자 검토 전, 채택 권한 미확정 | 원본 별도 보관 | §10 영수증 | 격리, 제품 포함 금지 |

## 8. Accessibility Constraints & Accepted Debt

제품 구현 전이라 아래 WCAG 2.2 AA 표는 **검사 계약**이다. N/A는 W1이 기존 페이지를 캡처하고 문서만 고정한다는 뜻이며, 이후 구현의 통과 판정이 아니다. 승인된 부채 없음.

| 항목 | W1 | 실제 브라우저 증거 또는 이후 필수 확인 |
|---|---|---|
| Contrast | N/A | 양 테마 캡처만 있음. 일반 글자 4.5:1, 큰 글자·제어 경계 3:1 측정 |
| Focus | N/A | `Rail-390x844-light.png` 닫기 초점. 전체 탭 순서와 가림 여부는 이후 점검 |
| Target size | N/A | `test/target-size.test.mjs` 확장 후 실제 포인터·터치 영역과 겹침 측정 |
| Keyboard | N/A | DOM 탐색으로 캡처. 키보드만으로 탭·핀·복귀·오버레이 실행 별도 확인 |
| Reflow & text spacing | FAIL (기존) | `Home-360x800-dark.png` 안내·결정 행 겹침. 320px 및 글자·단어·단락 간격 확대도 재검증 |
| Dragging / auth / help / entry | N/A | 새 핀 이동 대안·붙여넣기·중복 입력 방지 검증 전 |
| State-stable controls | N/A | 정지 상태만 촬영. 상태별 경계 상자 대조 필요 |
| System & surfaces | N/A | 기존 두 테마·토큰 확인. 변경 코드의 공통 구성요소와 토큰은 별도 검사 |

## 9. Ideal State & Gap Ledger · VISUAL_GATE

| 항목 | 현재 차이와 근거 | 종료 조건과 담당 | 상태 |
|---|---|---|---|
| Home / HB1 | 고정 16px `.note`, `.dline` 위에 19.5/22.1px 글자가 겹침 (`page.css:21,82`, `Home-360x800-dark.png`) | P0: 실제 한글 줄높이 ≥1.35, 확대 양 테마 전후 대조 | 열림 · 기존 |
| Home / GAP-4 | `Home-1440x900-light.png`에서 대기 전문이 먼저 펼쳐짐. 시드의 막힘은 0건 | P0/P1: 3·6개 프로젝트와 복합 조건에서 첫 막힘 좌표와 수를 재검증 | 열림 |
| Plans / Memento | `Plans-1024x768-dark.png`에 구세대 안내, `Memento-390x844-light.png`에 읽기 전용과 로딩 동시 표시 | P1/P2: 실제 데이터·오프라인·실패를 분리해 양쪽 재촬영. 기존 시드는 라이브 증거가 아님 | 열림 · 증거 범위 |
| 탐색 / GAP-6 | 원본 복귀와 12자리 조회 경로는 신규 | P1: 과거판에서 핀·카드 왕복, 없는 대상 비노출 | 설계만 고정 |
| 기준 / GAP-9 | §4의 40장과 명세를 고정 | 단계별 새 빌드에 같은 조합과 아래 게이트 적용 | BEFORE만 확인 |

### 매칭 분할

| 대상 | 판정 기준 | 기준 상태 / 필요한 추가 증거 |
|---|---|---|
| Matched · Home | BEFORE/AFTER 1:1 | `overview`, 홈 선택. 3/6 프로젝트 추가 상태는 원래 빌드에도 같은 입력 필요 |
| Matched · Convo | BEFORE/AFTER 1:1 | `first-session-overview`, 첫 대화 `ov` |
| Matched · Plans | BEFORE/AFTER 1:1 | `roadmap-index-legacy`, 구세대 로드맵 안내 |
| Matched · Memento | BEFORE/AFTER 1:1 | `offline`, 파일 모드 읽기 전용 |
| Matched · Rail | BEFORE/AFTER 1:1 | `inbox-open`, 수신함 패널 열림. 다른 모바일 본문에서는 패널 닫힘 |
| Greenfield · VL-chat, Triage, 담당자 패널 | DESIGN + 승인된 해당 시안 + v5 A/B | 가림 0/2, 핀 1/3, 거부·부분 실패·재개, 연결·충돌·공개 모드 |
| Greenfield · Filters, lookupId, 5-tab Hub | DESIGN + 승인된 해당 시안 + v5 A/B | 모든 조건과 빈 결과, 5개 탭, 비교 불일치, 딥링크·롤백·재진입 |
| Greenfield · Lesson Inbox | DESIGN + v5 A/B | 색인·빈 상태·충돌·철회·부분 복구·중단. 기존 메멘토 변경은 별도 매칭 |

**Self-gate.** 각 단계에서 한 화면과 공통 소비자를 함께 검사한다. `distill → polish → critique`, tastecheck와 HB6, draft guard, `detect --reflow`, 대상 테스트, `bun scripts/minify-page.mjs && bun scripts/minify-page.mjs --check`, `npm run check`, 실제 페이지의 양 테마·상태별 새 캡처와 형제 화면 한 쌍 이상. `check-component-consistency.mjs --root <project-root>`의 HB8을 먼저 통과한다. 해시·DPR·좌표·실제 스크롤 주체, 열린 컨트롤, Held/Failed/Re-entry/Switch/Twice, 누락·상속 문제를 분리한다.

**Same-build dual-oracle PASS plan.** 같은 빌드와 증거에 서로 다른 승인 모델 계열의 독립·맹검 세션을 배정한다. 호출마다 새 인라인 PNG 확인, `admission.json`, 직접 이미지 확인과 `validate-rehearsal-v5.mjs`·`coverage.mjs` 영수증 필수. A는 기능·HIG G–J, B는 한글·일관성·HIG A–F, 양쪽 모두 HB1–HB8. 승인 시안은 Step 5의 `image-diff` 픽셀 비교와 코드 검토 모두 승인되어야 한다. 기존 화면은 별도 `compare.mjs` X/Y·Y/X 순서 교환 후 판정한다. HB3은 겹치지 않는 `[start,end)` 실측 합으로 `(before−after)/before`를 반올림 없이 계산한다. 15% 초과 손실·40% 미만·가림은 실패, 분모 0은 미검증이다.

두 검토가 같은 빌드에서 모두 CLEAR, hard=0, major=0이고 범위와 증거가 완전해야 GOOD이다. 순서 불일치·누락·권한 거부는 HOLD/INCOMPLETE이며 확인된 실패는 그대로 남긴다. 최초 검토 포함 저위험 2회·제품 3회, 회당 약 20분 한도. 증거만 다시 찍을 때 시계를 초기화하지 않고 제품 수정 후에는 새 세션을 쓴다. 소진 시 중단한다. **W1은 개선이나 제품 PASS를 주장하지 않는다.**

## 10. Super-Stitch · Stage 2 screen receipt

**수령 완료 · 소유자 검토 대기.** 자식 세션에서 생성 도구를 호출하지 못해 `Blocked-in-task()` 지침에 따라 루트 세션이 직접 생성했다. 세 시안은 **참조 전용**이며 승인·면제 또는 시각 QA 통과를 뜻하지 않는다. §4 BEFORE나 HB3 분모로 쓰지 않는다.

- 프로젝트: `projects/66232511512456472` · OMO 상황판 · 프로젝트 중심 개편 (piomo-briefing) · `PROJECT_DESIGN` / `PRIVATE` / MCP.
- 업로드: `mcp_stitch_upload_design_md` → `projects/66232511512456472/screens/4411897178192650434` · DESIGN.md (`DOCUMENT`, 780×1768). 이 영수증을 추가하기 전의 `docs/DESIGN.md`는 32,460 bytes, SHA-256 `354947527431e883fd0e7e30df8a034895d03fabe75b456827feccd3823f2d62`였다.
- 디자인 시스템: 위 문서 화면에서 `mcp_stitch_create_design_system_from_design_md`로 만든 **OMO Dashboard** · `assets/e691e751103548acb3795c4f47d7a142`.
- 생성: Home은 `mcp_stitch_generate_screen_from_text` (`DESKTOP`, 세션 `17916127588251458227`), Hub와 VL-chat은 Stitch CLI 0.14.2. MCP `modelId`와 CLI `--model` 모두 생략했다. 서버 기본값은 `MODEL_ID_UNSPECIFIED`다.

### Stitch 화면과 원본 파일명

| 시안 · 캔버스 | 화면 ID | 스크린샷 파일 | HTML 파일명만 기록 |
|---|---|---|---|
| [OMO 상황판 · 홈 (1440px Light)](https://stitch.google.com/projects/66232511512456472?node-id=b9878df3f7ae471a87dd9eb8dde578ff) | `b9878df3f7ae471a87dd9eb8dde578ff` | `projects/66232511512456472/files/d51951ea06d241bfac996f59ae4e3d17` | `projects/66232511512456472/files/20686ac4b0e94a48a8dcd1e9dee23dc7` |
| [OMO 상황판 · 5-tab Project Hub](https://stitch.google.com/projects/66232511512456472?node-id=331e27de7e6c4e1c84e9cb4f67083405) | `331e27de7e6c4e1c84e9cb4f67083405` | `projects/66232511512456472/files/2574c59e2a034e97b44b3b622e0494e6` | `projects/66232511512456472/files/a3aceaccf53b4a5d96f548ae0500b3f4` |
| [OMO 상황판 · VL-chat 화면 피드백](https://stitch.google.com/projects/66232511512456472?node-id=fc57a91556ec4719825d8e48e44ff5c2) | `fc57a91556ec4719825d8e48e44ff5c2` | `projects/66232511512456472/files/d2d008f0c7054a2283ca5f7b8ca58437` | `projects/66232511512456472/files/f8b01f5090fa425f9b7bf1c98ef137c6` |

Home 링크는 프로젝트와 화면 ID로 구성했다. 제목의 1440px는 설계 기준이며 아래 PNG의 실제 너비와 다르다.

### 소유자 확인용 PNG

세 원본의 PNG 서명 `89504e470d0a1a0a`, 크기, 바이트 수와 SHA-256을 로컬 파일에서 대조했다.

| 절대 경로 | 크기 · bytes | SHA-256 |
|---|---|---|
| `C:/Users/USER/.omo-stable-500/home/.dori/state/lanes/briefing-board-notion-overhaul-exec-20261229/mockup-preview/Home-stitch-mockup.png` | 2560×2048 · 181919 | `4aa263533974f1857f1bf32d6d9dce2c23fde715d2864176d1e2cf24d24dbe27` |
| `C:/Users/USER/.omo-stable-500/home/.dori/state/lanes/briefing-board-notion-overhaul-exec-20261229/mockup-preview/Hub-stitch-mockup.png` | 2560×2048 · 661241 | `89d84681617c08dbbf75ffdb60a90b7453262ab640034e7b5a74972c81ec0b4f` |
| `C:/Users/USER/.omo-stable-500/home/.dori/state/lanes/briefing-board-notion-overhaul-exec-20261229/mockup-preview/VL-chat-feedback-stitch-mockup.png` | 2560×2048 · 332471 | `82cba8b06f3e622346fecad2fe305a205dac67c75107217900c1edc37addeb28` |

검토 범위는 홈의 한 행·필터, 허브의 진행·결정·화면 비교·결과·지식 탭, 피드백의 붙여넣기·가림 미리보기·핀별 상태다. 시안마다 다른 탐색 레일과 글꼴, 피드백 버튼의 장식 아이콘은 §3·§5·§6의 공통 규칙을 대체하지 않는다.

**4-layer quarantine:** ① 인증 정보는 환경에서만 취급한다. ② 이 문서와 제품 토큰이 원본 기준이다. ③ 생성물은 참조 전용으로 격리하며 Stitch 원본 HTML/CSS를 제품이나 문서에 복사하지 않았다. ④ 토큰·공통 구성요소와 대조한 뒤 소유자가 승인한 부분만 구현 후보로 삼는다. 구조화 영수증은 `<repo>/.omo/evidence/ulw/01a2bdfe-be51-74d2-916c-fa2b2c4270a9/a1/stitch-receipt.json`에 둔다.
