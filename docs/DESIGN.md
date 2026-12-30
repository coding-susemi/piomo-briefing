# PiOMO 상황판 · Concept A UX × Concept B Color 하이브리드 설계 계약

**W0 · DESIGN_HUB v5.0 · Steps 1–4 · BEFORE 고정 (`2b6cb35`).** 이 문서는 `briefing-uxui-ab-hybrid-20261229` 구현의 단일 설계 계약이다. 기존 `gen-67`의 평면 표(`view.js:761-793`) 명세를 완전히 폐기하고, 소유자가 확정한 **Concept A 카드형 작업실 UX + Concept B 라이트/다크 색상 팔레트 + 미니멀 OmO Cat SVG 브랜드·파비콘 + 좌측 최상단 상시 고정 `프로필·에이전트` 스위처** 하이브리드 계약을 고정한다. W0은 BEFORE 기준선과 설계 계약만 고정하며 제품 구현 PASS를 주장하지 않는다.

## 1. Atmosphere & Identity · 의도와 5-line brief

1. **Surface** — 매일 여러 프로젝트를 병행하는 소유자가 첫 화면(`.cover` `오늘의 작업실`)에서 `내 답 필요`(`s0`)와 `막힘`(`s1`)을 상단 나란히 바로 확인하고, 2열 프로젝트 카드(`.panel.project`)에서 실제 완료 진행률(`완료/전체` + `%` `<progress>`)과 최신 사유를 훑은 뒤, 한 번의 클릭으로 5개 탭 프로젝트 허브·이미지 핀 피드백·프로필 전환까지 끊김 없이 다룬다.
2. **Keep** — 기존 백엔드 원장·권한·딥링크·피드백·메멘토 API 계약, `assets/icons/lucide/`와 `#icon-sprite` 순수성, 엄격한 CSP(`img-src 'self' data:`, 외부 폰트·네트워크 금지), 로컬 오프라인 `file://` 스냅샷, 레거시 비프로젝트 모드(`!st.projectBoard`) 셸 계약, `사무실` 기본 제외.
3. **Change** — (a) `gen-67` 홈 평면 표를 Concept A 카드형 작업실로 전면 교체, (b) 7개 상호작용 화면 전체를 Concept B 라이트/다크 팔레트(`tokens.css` `light-dark()`)로 통일하되 Canvas 가림용 정적 `--ink: #1a1c1f` 유지, (c) 미니멀 OmO Cat SVG(`assets/icons/omo-cat.svg`, `#brand-sprite`, `#brand-omo-cat`)와 퍼센트 인코딩 SVG 파비콘 내장, (d) `#rail` 하이브리드 지속 사이드바 최상단(`홈` 바로 아래)에 `프로필·에이전트` 영구 고정 및 설정 내 중복 버튼 제거, (e) `gen-67` 3대 실화면 결함(`ageMs` 해시 변동/클릭 무반응, `계획 미작성` 오탐 및 `#1995` 상단 고착, `omo-briefing.ui.v2` `conv` 고착) 근본 수리.
4. **Reference disposition** — `mockups/notion-uxui-v2-20261229/`에서 Concept A의 레이아웃·간격·카드 위계·5탭 허브 구조와 Concept B의 라이트/다크 색감 팔레트를 채택하고, 시안의 모의 메모리 상태(`feedback.js` 등)는 제외해 실제 제품 백엔드 슬롯(`BriefFeedbackCompose`/`BriefFeedbackView`, `BriefLessonInbox`, `/profiles/state`, `/project-data/<key>/`)에 직결한다. 행동 버튼의 장식 기호(`✓`/`↗`), 장식용 통계 타일, 외부 템플릿·웹폰트는 제외한다.
5. **Verification owner** — 구현 담당자가 동일 빌드(`dist/src/server.mjs` + 오프라인 `file://`)에서 격리 라이브 상태 사본 E2E·시드 워크플로 E2E·정적 스캐너·`frontend/detect --reflow`·캡처를 실행하고, 서로 다른 승인 모델 계열의 독립 맹검 `visual-qa` v5.0 이중 오라클(Bundle A `home-shell`, Bundle B `project-hub-5tabs`, 각 `<= 20` 호출)이 최종 판정하며, 라이브 `scripts/install.mjs`는 소유자 승인 관문으로 분리한다.

### 화면별 5항 브리프

| Surface | Keep | Change: 첫 행동 | Reference disposition | Verification owner |
|---|---|---|---|---|
| Home · 오늘의 작업실 | 결정, 막힘, 필터, 조회 ID, 미분류함 | 상단 긴급 배너(`s0`/`s1`) 또는 2열 `.panel.project` 카드 클릭으로 5탭 허브 진입 | Concept A 카드·배너·`.cover` 채택, `gen-67` `.project-table` 폐기, Concept B 팔레트 적용 | W2/W3/W5 · 카드 위계·실데이터 진척·클릭 무반응 0건 |
| Sidebar · 지속 탐색 & `프로필·에이전트` | 레거시 `!st.projectBoard` 레일, `사무실` 기본 숨김 | 좌측 최상단 `홈` 바로 아래 `프로필·에이전트` 1클릭 전환 / 모바일 `메뉴` 토글 | Concept A 248px(`<=1180px: 210px`) 지속 사이드바를 `#rail`에 수용, `#side`는 Home/Hub/Plans/Memento에서 접어 이중 사이드바 방지, 설정 내 중복 버튼 제외 | W2/W3/W5 · 1024px 줄바꿈 0, 모바일 메뉴+Escape 복귀 |
| 5-tab Project Hub | 원본 대화·결정·버전·핀·메멘토 근거 | `roadmap` / `decisions` / `compare` / `feedback` / `memento` 5탭 왕복 및 원본 복귀 | Concept A `.detail` 헤더·`.tabs` 채택, 중복 `.ph-nav` 제외, 기존 `BriefFeedback*`/`BriefLessonInbox` 실슬롯 연결 | W2/W3/W5 · 5탭 전환·스냅샷 회전 1회 재시도·Back/Forward |
| VL-chat · `핀 피드백` 탭 | 가림 픽셀 소거, 1–3핀, 수신 영수증 | PNG/JPEG/WebP ≤8 MiB 첨부 또는 `Ctrl+V` → 가림 확인 → 1–3핀 전송 및 `resolve`/`reopen`/`retry` | 시안 `feedback.js` 모의 상태 제외, 실제 `BriefFeedbackCompose`+`BriefFeedbackView`와 `{ current }` `image.sha256` 분리 가드·정적 `--ink` 유지 | W1/W2/W3/W5 · 가림 불투명도·분리 가드·4번째 핀 거절 |
| Memento · `메멘토` 탭 | 교훈 후보함·역링크·철회/복구 규칙 | `원본 rN · 핀 M` 역링크 클릭으로 원래 프로젝트 버전/핀 즉시 복귀 | `BriefLessonInbox` + `BriefCards` 실슬롯 유지, `page.js` `syncLessons`를 `memento`/`knowledge` 양쪽 모두 마운트 | W2/W3/W5 · 역링크 왕복·HTTP 403 읽기 전용 강등 |
| Secondary · `plans`/`memento`/`settings`/`conv` | 전체 로드맵, 메멘토, 설정, 레거시 대화 | Concept B 토큰을 `--c-*` 브리지로 자동 상속해 화면 간 색감·대비 일관성 유지 | 별도 테마 분기나 ad-hoc 색상 리터럴 제외, `settings`에서만 `사무실 표시` opt-in 토글 제공 | W1/W5 · 4개 보조 화면 라이트/다크 스모크 및 HB8 |

### 참조 분해 (Adopt / Modify / Exclude + 근거)

| 관찰 축 | Adopt / Modify / Exclude | 확인 근거 |
|---|---|---|
| 위계 | Concept A `.cover` + 상단 긴급 2열 배너(`s0`/`s1`) + 2열 `.panel.project` 카드 채택 / 긴급 0건 시 배너 접기·2건 이상 시 건수 배지 표시로 보완 / `gen-67` `.project-table`·중복 `.ph-nav` 제외 | `mockups/notion-uxui-v2-20261229/workspace.{js,css}`, BEFORE `home-1440x900-light-top.png` |
| 색상 | Concept B 라이트/다크 팔레트(`#f6f7fc`/`#5143bd` · `#101117`/`#bbb3ff` · aqua `s3`)를 `tokens.css` `--b-*` + `--c-*` `light-dark()` 브리지로 채택 / 정적 `--ink: #1a1c1f`는 Canvas 가림 불변식으로 분리 유지 / 소비자 시트 raw hex 제외 | `mockups/notion-uxui-v2-20261229/tokens.css:20-31`, `src/page/feedback-compose.js:66` |
| 글자 | 시스템 한글 폰트(`--font-ui`, `--font-mono`)·`tabular-nums`·`keep-all` 유지 / Concept A 크기 계층(`--body: 0.9375rem`, `--small: 0.875rem`, `h1 clamp`)과 한글 `line-height >= 1.35×` 적용 / 외부 웹폰트 제외 | `mockups/notion-uxui-v2-20261229/workspace.css:1-16`, BEFORE `home-360x800-130pct-dark-top.png` |
| 간격 | Concept A `--curve: 16px`, `--pad: 24px`, `--rail: 248px`(`<=1180px: 210px`), `.sheet max-width: 1230px`, 14/20px 그리드 간격 채택 / `360×800@130%` 10–14dp+ 세로 리듬·44px 터치 타깃 유지 / 중첩 카드·이중 사이드바 제외 | `mockups/notion-uxui-v2-20261229/workspace.css:21-45,98-146`, `QA.md` |
| 상태 | `ageMs` 제거로 스냅샷 해시 안정화, 회전 시 1회 재시도 + `#route-error[role="alert"]`, 3계층 계획 집계, `uiGen:'ab-hybrid-v1'` 1회 마이그레이션 적용 / 실패를 빈 목록·0%로 위장 금지 | BEFORE `baseline/manifest.json` (3대 결함 재현 로그) |
| 자산 | `assets/icons/lucide/`와 `#icon-sprite` 100% 원형 보존 / 신규 미니멀 OmO Cat SVG(`assets/icons/omo-cat.svg`, `#brand-sprite`, 퍼센트 인코딩 SVG 파비콘) 분리 추가 / 행동 버튼 `✓`/`↗` 기호 및 Stitch 원본 HTML 복사 제외 | `assets/icons/lucide/LICENSE`, `test/render.test.mjs:486`, `test/icons.test.mjs` |

## 2. Color & Brand · Concept B 팔레트, Canvas 불변식, OmO Cat 브랜드

`src/page/tokens.css`가 `PAGE_CSS`의 첫 시트이며, 모든 색상 리터럴은 이 파일에만 둔다. `:root[data-theme="light"|"dark"]`와 `light-dark()`로 시스템 및 사용자 선택 테마를 따른다. 소비자 시트(`page.css`, `shell.css`, `project-hub.css`, `convo.css`, `roadmap-view.css`, `profiles-view.css` 등)는 raw hex/rgb/hsl 리터럴을 쓰지 않고 `--b-*` 및 브리지된 `--c-*` 토큰만 참조한다. 모든 7개 상호작용 화면(`Home`, `5-tab Hub`, `Profiles/Agents`, `Global Roadmap`, `Memento`, `Settings`, `Legacy Convo`)이 동일 토큰 계층을 공유한다(`src/board-deeplinks.mjs:23-35` 단독 거부 HTML 셸은 명시적 범위 외).

### Concept B 적응형 토큰 (`--b-*`, `light-dark()`)

| 역할 | 토큰 | Light | Dark | 용도 및 대비 기준 |
|---|---|---|---|---|
| 작업 바탕 | `--b-paper` | `#f6f7fc` | `#101117` | 페이지 배경(`--c-main`, `--c-sunk` 브리지) |
| 사이드바 면 | `--b-side` | `#edeff7` | `#15161e` | 지속 사이드바(`--c-rail`, `--c-side` 브리지) |
| 카드·패널 | `--b-card` | `#ffffff` | `#1c1e29` | `.panel`, `.project`, 팝오버(`--c-elev`, `--c-pop` 브리지) |
| 주 잉크 | `--b-ink` | `#1d2034` | `#f4f5fe` | 제목·본문(`--c-fg` 브리지, 본문 대비 `>= 4.5:1`) |
| 보조 잉크 | `--b-dim` | `#575e77` | `#b2b7cc` | 메타·시각·보조 설명(`--c-fg-2`, `--c-fg-3` 브리지, `>= 4.5:1`) |
| 경계선 | `--b-edge` | `#d7dbe8` | `#323544` | 카드·섹션 구분선(`--c-line` 브리지) |
| 제어 외곽선 | `--b-line` | `#6b7188` | `#878da4` | 입력·테마·보조 버튼 경계(`--ctl-edge`, `--c-line-strong` 브리지, `>= 3:1`) |
| 주 강조 | `--b-accent` / `--b-on` | `#5143bd` / `#ffffff` | `#bbb3ff` / `#1a153f` | 주 행동 버튼·초점선·진행률(`--c-primary`/`--c-on-primary`/`--c-accent` 브리지) |
| 선택·호버 면 | `--b-tint` / `--b-hover` | `#e3e3fc` / `#e8eaf2` | `#302e50` / `#252838` | 활성 탭/네비(`--fill-sel`), 호버(`--fill-hover`) |
| 상태 `s0` (내 답 필요) | `--action` / `--warm` | `#874307` / `#fbefda` | `#ffcd86` / `#423628` | 긴급 배너 1·상태 도트(색 단독 금지, 상태명 병기) |
| 상태 `s1` (막힘·오류) | `--stop` / `--rose` | `#9a3931` / `#fbe7e2` | `#ffaba0` / `#472f2d` | 긴급 배너 2·오류 경고·삭제 행동 |
| 상태 `s2` (검토 대기) | `--review` / `--lilac` | `#655296` / `#ede9fc` | `#c7b7ff` / `#3a3457` | 검토 요청 상태 도트·배지 |
| 상태 `s3` (진행·완료) | `--aqua` / `--sea` | `#18775e` / `#dff2e9` | `#8adde0` / `#214549` | Concept B 청록(aqua) 진행·답변 완료 상태 |
| 프로젝트 엠블럼 | `e0..e3` | `purple/lilac`, `aqua/sea`, `amber/sand`, `blue/ice` | 다크 대응 토큰 | 카드 및 사이드바 프로젝트 식별 배지 |
| 핀 마커 | `--image`, `--mark`, `--markInk` | `#191c31`, `#ffcc65`, `#202135` | 동일 고정 고대비 | 이미지 캔버스 프레임 및 1–3번 핀 강조 |

### CRITICAL 불변식 · 정적 Canvas 가림 잉크 (`--ink`)

`src/page/tokens.css`의 **`--ink: #1a1c1f`** 와 **`--paper: #e6e6e9`** 는 절대 `light-dark(...)`로 재정의하지 않고 **고정 불투명 16진수 색상**으로 유지한다. `src/page/feedback-compose.js:66`이 `ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim()`으로 Canvas 2D 가림 사각형을 칠하기 때문에, `light-dark(...)` 문자열이 들어가면 브라우저 Canvas가 값을 무시하고 가림 픽셀이 깨진다. 모든 적응형 UI 텍스트 잉크는 `--b-ink`와 `--c-fg`를 통해서만 전환한다.

### 미니멀 OmO Cat 브랜드 SVG & CSP 안전 파비콘

- **원본 자산**: `assets/icons/omo-cat.svg` — 24×24 viewBox의 미니멀 기하학 고양이 마크(뾰족한 귀 + 둥근 머리 + 최소화된 눈). `src/render.mjs:1340-1366`의 `ICON_SHAPES` 화이트리스트(도형 태그만 허용, `style`/`fill`/`stroke`/`on*` 속성 금지)를 통과한다.
- **분리 스프라이트**: `assets/icons/lucide/`와 `#icon-sprite`, Lucide ISC/MIT 라이선스 주석은 100% 원형 그대로 둔다. `src/render.mjs`의 `brandSprite(fs)`가 `#icon-sprite` 바로 뒤에 `<svg id="brand-sprite" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden" aria-hidden="true" focusable="false"><symbol id="brand-omo-cat" viewBox="0 0 24 24">...</symbol></svg>`를 출력하고, `src/page/icons.js`의 `BriefIcons.brand(cls)`가 `<use href="#brand-omo-cat">`로 렌더한다.
- **파비콘**: `src/render.mjs:1395`의 빈 `<link rel="icon" href="data:,">`를 정적 퍼센트 인코딩 SVG 데이터 URI(`<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;charset=utf-8,...">`, `#5143bd` 둥근 타일 + `#ffffff` OmO Cat 마크)로 교체한다. URI 내부의 `xmlns`는 반드시 **`http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg`** 로 퍼센트 인코딩하며, 리터럴 `http://`·`https://`와 `<style>` 태그를 일절 포함하지 않아 엄격한 CSP(`img-src 'self' data:`)와 `test/render.test.mjs:486` 규칙을 모두 만족한다.
- **1024px 줄바꿈 방지**: `.sh-brand`는 `white-space: nowrap`과 `<=1180px` 축소 간격으로 `1024×768`에서 브랜드명이 단어 중간에 꺾이지 않게 고정한다.

## 3. Typography · 시스템 한글 계층

| 단계 | 토큰 / 규칙 | 크기 · 굵기 · 줄높이 | 용도 |
|---|---|---|---|
| 페이지 제목 | `.cover h1`, `.detail h1` | `clamp(1.65rem, 2.4vw, 2.2rem)` / 700 / `1.38`, `letter-spacing: -0.04em` | 화면 대표 제목 하나(`tabindex="-1"`) |
| 섹션·카드 제목 | `h2`, `.project .title b` | `1.2rem` / 600–700 / `1.45`, `letter-spacing: -0.03em` | `내 프로젝트`, 카드 제목, 허브 섹션 제목 |
| 본문·행동 | `--body` (`--fs-base`) | `0.9375rem` (15px, 모바일 `--fs-base` 17px 대응) / 400–600 / `1.55` | 대표 사유, 다음 행동, 결정 질문, 버튼 |
| 메타·보조 | `--small` (`--fs-sm`) | `0.875rem` (14px, `@media (max-width:599px) { --fs-sm: 15px }`) / 400–500 / `1.48` | 담당자, 경과 시각, 완료 분수, 상태 도트 |

`--font-ui`("Segoe UI Variable Text", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", system-ui, sans-serif)와 ID·코드용 `--font-mono`만 사용하며 외부 폰트를 요청하지 않는다. 수치는 `font-variant-numeric: tabular-nums`, 본문은 `word-break: keep-all; overflow-wrap: anywhere`를 적용해 한글 조사·숫자·단위를 자연스럽게 유지하고 긴 경로는 컨테이너 내부에서 줄바꿈한다. 모든 한글 텍스트의 실측 `line-height >= 1.35×`를 만족하며, `360×800@130%` 확대 시 필수 정보는 다음 줄로 재배치되고 버튼 문구가 두 줄로 붕괴하지 않도록 버튼 그룹을 줄바꿈한다.

## 4. Spacing, Shell Topology & Layout · Step 3→4 pre-coding gate

**Budget declaration — Concept A Card Workspace + 5-Tab Project Hub.** 홈은 넉넉한 여백과 2열 카드형 작업실(긴급 2열 배너 + 2열 `.panel.project` 카드), 상세는 단일 5탭 허브(`roadmap | decisions | compare | feedback | memento`)다. 빈 공간은 장식 타일로 메우지 않으며, 긴급 항목이 0건이면 `.pair.priorities`를 깔끔히 접고, 2건 이상이면 최상단 항목과 건수 배지를 표시한다.

- **Concept A 기하 토큰**: `--curve: 16px`, `--pad: 24px` (`<=1180px: 18px`), `--rail: 248px` (`<=1180px: 210px`), `.sheet { max-width: 1230px; padding: 36px clamp(32px, 4.4vw, 72px) 56px }` (`<=760px: 20px 16px 40px`), `.pair` 2열 그리드(`gap: 20px`, `<=960px` 1열), 카드 내부 `gap: 14px–16px`.
- **타깃·리듬**: 모든 상호작용 요소 `min-height: 44px` (`--hit: 44px`), 포인터 최소 `24×24px`, 인접 터치 간격 `>= 8px` (`--sp-2`). `360×800@130%`에서 블록 간 세로 간격 `10–14dp+`(`12–16px`), 가로 여백 `16px`, 페이지 가로 스크롤 `0`.

### 이중 모드 셸 위상 (Legacy vs Hybrid Project Board)

1. **레거시 모드 (`!st.projectBoard`)**: 기존 `RAIL` 순서 `['home','conv','inbox','plans','office','memento','archive','profiles','settings']`와 `#rail` + `#side` + `#tabs` DOM 계약을 100% 보존한다(`test/shell-polish.test.mjs`, `test/shell.test.mjs`, `test/icons.test.mjs` 무회귀).
2. **하이브리드 프로젝트 모드 (`st.projectBoard === true`, `.sh-projects` on `.sh-shell`)**:
   - **단일 지속 사이드바 (`<nav id="rail" class="sh-rail sh-rail-hybrid">`)**: 폭 `248px` (`<=1180px: 210px`). 상단부터 (a) `.sh-brand` (`BriefIcons.brand('ic-brand')` + `PiOMO` + `<small>상황판</small>`), (b) 주 메뉴 최상단 1번 **`홈`** (`home`), 2번 **`프로필·에이전트`** (`profiles` — **영구 상시 고정**, 절대 숨기지 않음; 기존 `shell.js:889` 숨김·`846-847` 설정 내 중복 버튼·`895` 설정 하이라이트 제거), (c) 테두리 테마 토글(`1px solid var(--b-line)`) + 모바일 전역 `메뉴` 버튼(`data-sh="toggleMenu"`, `aria-controls="sh-global"`, `aria-expanded`, `Escape` 시 포커스 복귀), (d) `#sh-global` 영역(`전체 로드맵` `plans`, `메멘토` `memento`, `설정` `settings`, 보조 `대화`/`보관함`, `e0..e3` 엠블럼이 붙은 `프로젝트` `<a href="..." data-board-path="/p/<pid>" class="sh-proj-link">` 목록, 하단 활성 프로필 요약).
   - **이중 사이드바 방지 (`<aside id="side">`)**: `home`, `project`, `plans`, `memento` 화면에서는 `data-side="closed"`로 접어 `248+260px` 이중 사이드바를 원천 차단하고, `profiles`(`BriefProfiles.side`), `settings`, `conv`, `inbox`, `archive` 진입 시에만 `#side`를 깔끔하게 연다.
   - **레거시 탭바 억제**: `shell.js:899`를 유지해 `home`/`project`에서 구형 30px 대화 탭바가 되살아나지 않게 하며, `.sh-projects`에서 중복 상단 `.sh-tabs` 바를 시각적으로 접는다.
   - **`사무실` 기본 제외**: `showOffice: false`, `officeHidden: true`를 기본값으로 고정해 기본 사이드바에 `사무실`을 노출하지 않는다. 소유자가 `설정`에서 명시적으로 켠 경우와 기존 `/office`·`#office` 경로만 보존한다.

### BEFORE lock · W0 최신 배포 기준선 (`2b6cb35`)

UI 수정 전 W0 `git rev-parse HEAD` = **`2b6cb356b32771d848795cf41d2773a5d1e659cb`** (`2b6cb35`). 빌드된 `dist/src/server.mjs` (`OWN_GENERATION = 67`, `createBoardServer`, `portBase: 0`, 외부 전달 비활성)를 격리된 `mkdtemp()` 라이브 상태 사본 위에서 기동하고, `node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-ab-hybrid-baseline.mjs` + 헤드리스 `agent-browser-local` 전용 세션으로 캡처했다.

- **보관 위치**: `<repo>/.omo/evidence/briefing-uxui-ab-hybrid-20261229/baseline/manifest.json` (최초 `2b6cb35` 캡처 원본 SHA-256 `8baca3525f70d0330e6e38813fe38a67187e33df1043c40a223dba3de05c854e` / `345,327 B`, W0 하네스 보강 커밋 SHA·영수증 경로 메타데이터 반영), 독립 검증 영수증 `baseline/receipts/`(5종), 및 요약 영수증 `task-1-briefing-uxui-ab-hybrid-20261229.json`.
- **캡처 매트릭스 (172장, 전원 PNG 헤더/크기 검증 통과)**: `1440×900`, `1024×768`, `390×844`, `360×800@130%`(루트 130% + 고정 `--fs-*` 1.3배), `1920×1080` × `light`/`dark` × `top`/`end` — `home`(20) + `hub-{progress,decisions,compare,results,knowledge}`(100) + `profiles`(20) + 4개 보조 화면 `plans`/`memento`/`settings`/`conv`(`1440×900`, `390×844` × `light`/`dark` × `top`/`end`, 32) + Sibling-Screen 앵커 4쌍(`home` vs `hub-progress`/`profiles`).
- **라이브 무손상·보안 증명**: `refuse-live-writes.mjs` (`LIVE_HOME_WRITE_REFUSED`) 활성 검증 + 격리된 `mkdtemp()` 사본(하네스 라이브 쓰기 0건, `harnessZeroLiveWrites: true`) + Windows NTFS 링크 가드(`lstatSync` + `realpathSync.native` + `nlink===1`, `--selftest-link-guard` / `--selftest-guards` 검증) + 핵심 상태 전후 SHA-256 일치(`665729588ea6dc454ec915d8358898f0817f003d532124b9b56cf91046183d73`, `coreStateExactMatch: true`)와 전체 트리 비교(`fullTreeExactMatch: false`, 호스트 동시 변경 `published.json` 1건 분리 보고) 구분 + 비밀/토큰 유출 스캔 `secretLeaks: 0` + `omo-ab-before-` 접두어 전체 부재 검증(`sessionAbsent: true`, `prefixAbsent: true`, 실패 폐쇄형 스키마 검증).
- **재현된 `gen-67` 3대 결함(레드 상태)**:
  1. **결함 #1 (`ageMs` 해시 변동 & 프로젝트 클릭 무반응)**: 60초 TTL 내 5초 경과만으로 스냅샷 해시가 `c57630f6...` → `ae9d6c31...`로 변동(라이브 `project-data/`에 `434`개 디렉터리 누적), 상세 요청 중 SSE 회전 시 오류 표시 없이 홈에 머무는 무반응 재현(`silentClickDeathReproduced: true`).
  2. **결함 #2 (`계획 미작성` 3/3 오탐 & `#1995` 상단 고착)**: 실제 사본 `state/plans/`에 `voice-live-chat-android`(`20/20`), `기타 작업`(`16/16`), `susemi-dori`(`10/10`)가 존재하나 3개 프로젝트 모두 `계획 미작성` 오탐(`noPlanFalsePositives: 3`). `voice-live-chat-android` 대표 사유에 13.4시간 낡은 `question-timeout` `#1995`(`other-plan-read`)가 최신 `#1996`보다 상위에 노출(`stale1995RankedAbove1996: true`).
  3. **결함 #3 (`conv` 고착 & `profiles` 숨김)**: `omo-briefing.ui.v2`(`view:'conv'` + `active`) 시드 후 루트 재진입 시 구형 대화 탭에 고착(`stayedStuckInConv: true`), 홈 `#rail`에 `profiles` 버튼 0개(`profilesHiddenFromTopLevelRail: true`, 설정 `#side` 내부에 매몰).
- **기존 페이지 용량 기준선 (`test/icons.test.mjs`)**: `1,090,357 B` (`6/7` 통과, 기존 `797,329 B` 한도 대비 `+293,028 B` 기누적 초과 1건). 테스트 삭제/건너뛰기 없이 W4 압축으로 `<= 950,000 B`(`>= 150 KB` 순감소) 달성 후 잔여 한도 판단을 Todo 15 소유자 관문으로 이관한다.

### Layout: 화면별 스크롤 책임 (`/visual-qa` A12 계약)

| Layout: screen — problem → pattern | Scroll owner | Anti-patterns |
|---|---|---|
| Layout: Persistent Sidebar & Mobile Menu — 전역 탐색·프로필·프로젝트 상시 접근 → [fixed-sidenav-shell](https://github.com/changeroa/StyleGallery/blob/main/patterns/viewport-shell/fixed-sidenav-shell.md) | `#rail` (`.sh-rail-hybrid`, 모바일 `<=760px` 상단 바 + `#sh-global.expanded`) | `248+260px` 이중 사이드바, `profiles` 설정 매몰, `1024px` 브랜드 줄바꿈 |
| Layout: Home Card Workspace — 긴급 대응과 프로젝트 현황 동시 스캔 → [grid-card-workspace](https://github.com/changeroa/StyleGallery/blob/main/patterns/viewport-shell/fixed-sidenav-shell.md) | `#main` (`.sheet max-width: 1230px`) | 레거시 `.project-table`, 가로 스크롤 유발, 빈 긴급 배너 자리 차지 |
| Layout: Urgent Pair & Filters & lookupId — 우선 행동과 필터/조회 근접 배치 → [cluster](https://github.com/changeroa/StyleGallery/blob/main/patterns/in-line-grouping/cluster.md) | `#main` 내 흐름 배치(별도 스크롤 없음) | 긴급 0건 시 빈 박스 노출, IME 조합 중 제출, 헤더 밖 오류 |
| Layout: Triage — 원본과 연결 대상 확인 → [list-detail](https://github.com/changeroa/StyleGallery/blob/main/patterns/split-sidebar/list-detail.md) | `[data-triage-body]`, 배경 비활성 | 이중 서랍, 폴더명·제목 기반 자동 배정 |
| Layout: 5-tab Project Hub — 헤더·탭 고정 및 단일 본문 전환 → [scroll-body-shell](https://github.com/changeroa/StyleGallery/blob/main/patterns/viewport-shell/scroll-body-shell.md) | `#main` 또는 활성 `[data-hub] [role=tabpanel]` 단일 스크롤 주체 | 중복 `.ph-nav`, 5개 패널 동시 노출, 중첩 세로 스크롤 |
| Layout: VL-chat `핀 피드백` — 캔버스와 1–3핀 메모 대조 → [switcher](https://github.com/changeroa/StyleGallery/blob/main/patterns/split-sidebar/switcher.md) | `[data-hub-feedback]` (`.annotator`: 데스크톱 `1.7fr 1fr`, `<=960px` 1열) | 모의 `feedback.js` 이식, 여백 기준 핀 좌표, `light-dark()` `--ink` |
| Layout: Memento `메멘토` 탭 — 교훈 후보·역링크 왕복 → [list-detail](https://github.com/changeroa/StyleGallery/blob/main/patterns/split-sidebar/list-detail.md) | `[data-lesson-inbox]` 활성 탭 패널 | 목록 위치 유실, HTTP 403 시 크래시/무반응 |
| Layout: Profiles/Agents — 프로필·에이전트 선택과 역할 매핑 → [split-sidebar](https://github.com/changeroa/StyleGallery/blob/main/patterns/split-sidebar/list-detail.md) | `#side .sh-scroll` (`BriefProfiles.side`) + `#main` (`BriefProfiles.render`) | `#rail`에서 숨김, `settings` 중복 경로 유지 |

## 5. Components, Routing, Migration & State Contract

### 공유 구성요소 카탈로그 (복제 금지)

| 역할 | 제품 원형 (`src/page/`) | 계약 및 소비자 |
|---|---|---|
| 브랜드·아이콘 | `icons.js` (`BriefIcons.icon`, `BriefIcons.brand`) | `#icon-sprite`(Lucide 전용)와 `#brand-sprite`(`#brand-omo-cat`) 분리. 모든 화면 공유 |
| 토큰·테마 | `tokens.css` (`--b-*`, `--c-*`, 정적 `--ink`) | 모든 7개 화면과 `feedback-compose.js:66` Canvas 가림 |
| 셸·탐색 | `shell.{js,css}` (`rail`, `side`, `tabs`, `toggleMenu`) | 레거시 모드 유지 + 하이브리드 지속 사이드바(`홈` → `프로필·에이전트` 상시 고정) |
| 홈 카드·긴급 배너 | `view.js` (`projectHome`), `page.css` | `.cover`, `.pair.priorities`, `.project-filters`, `.panel.project`, `.meter`, `triageTrigger` |
| 라우터·오류 배너 | `board-router.js`, `page.js` (`#app` 위임 + `#route-error`) | 모든 `[data-board-path]` 앵커/버튼 단일 위임, 스냅샷 회전 1회 재시도 |
| 5탭 프로젝트 허브 | `project-hub.{js,css}` | `roadmap|decisions|compare|feedback|memento` (독립 별칭 `progress`/`results`/`knowledge` 양방향 정규화) |
| 핀 피드백 실슬롯 | `feedback-compose.js`, `feedback-view.js` (무수정) | `[data-hub-feedback]` 마운트, `{ current }` `image.sha256` 분리 가드, `resolve`/`reopen`/`retry` |
| 교훈·메멘토 실슬롯 | `lesson-inbox.js`, `cards-view.js` | `[data-lesson-inbox]` (`memento`/`knowledge` 양쪽 마운트), 역링크 `원본 rN · 핀 M` |

### 핵심 데이터·라우팅·마이그레이션 불변식

1. **스냅샷 키 안정화 (`src/project-publication.mjs`)**: `rows`와 `details`에서 오직 `freshness.report.ageMs`와 `freshness.projection.ageMs`만 제거한 정규화 객체를 SHA-256 해시와 `index-N.{json,js}`/`detail-<pid>.{json,js}` 직렬화 양쪽에 동일하게 사용한다(`generatedAt`은 `latest.{json,js}`에만 유지).
2. **3계층 계획 집계 & 의미 상태 정규화 (`src/board-projects.mjs`, `src/project-progress.mjs`)**: `board-v1/plans/` > 검증된 `state/plans/<planId>/`(타 프로젝트 소속 충돌만 거절하고 미결합 선행 세션 `projectId == null`은 허용) > 검증된 `s.plan` 순으로 중복 없이 집계한다(`cwd`/제목/슬러그/PID 추측 금지). 작업 마크는 `status.boxes[id]` → `t.mark` → `t.state`(`done→x`, `dropped|stopped→~`, `doing|todo→' '`) 순으로 정규화한다.
3. **최신 결정 우선 & 안전한 타임아웃 대체 (`src/project-model.mjs`, `src/render.mjs:1079`)**: `render.mjs`가 `d.requestId`를 보존하고, `project-model.mjs`는 `source === 'question-timeout'` 이면서 `blocks !== true`인 항목을 동일 세션의 더 최신 유효 보고(일시적 `meta.errors['server:sse']`로 차단 금지)/더 최신 타 `requestId` 결정/종료 상태일 때만 `supersededBy: 'timeout_superseded'`로 이력 강등한다. 활성 결정은 `blocks DESC, createdAt DESC, id DESC`로 정렬한다.
4. **단일 루트 `[data-board-path]` 위임 (`src/page/page.js`, `src/page/board-router.js`)**: `#app`에 단일 클릭 위임(`closest('a[data-board-path],button[data-board-path]')`, 중첩 SVG 허용, Ctrl/Cmd/Shift/중클릭 새 탭 보존, `BriefProjectHub.bind(..., { delegateRoutes: false })`)을 둔다. 라우터는 사용자 탐색 중 스냅샷 키 회전을 감지하면 동일 `navEpoch`·단일 히스토리 엔트리로 최대 1회 자동 재시도하고, 2회 회전·403·404·410·네트워크 실패 시 `#main` 외부의 이스케이프된 `#route-error[role="alert"]`를 노출한다. 모든 프로젝트 경로는 `view: 'project'`에 유지한다(세션 존재 시 `conv` 튕김 제거).
5. **1회 `uiGen: 'ab-hybrid-v1'` 마이그레이션 (`src/page/shell.js`, `src/page/page.js`)**: 기존 브라우저(`omo-briefing.ui.v2`에 `view:'conv'` + 30일 유지 `active`)가 루트(`/`, 빈 `#`)로 최초 진입할 때 `!userNavigated` 조건에서 1회만 `view: 'home'`, `active: null`, `uiGen: 'ab-hybrid-v1'`로 전환한다. `theme`/`tabs`/`favs`/`pinned`/`seen`/`showOffice`/`sub`/`shown`/`follow`와 명시적 딥링크(`/p/...`, `/office`, `/l/...`)는 보존하며, `localStorage` 차단 시 메모리 폴백 래치로 SSE마다 재전환되지 않게 막는다.
6. **5탭 Project Hub ID 계약 (`roadmap | decisions | compare | feedback | memento`)**:
   - `roadmap` (`로드맵`, 독립 별칭 `progress`): 번호 단계 행(`01`/`02`), `완료/전체` `<progress>`, 단계 드릴다운, 전체 로드맵 링크, 접히는 대화·작업자·담당자(`대화 열기` 탈출 경로 포함).
   - `decisions` (`진척·결정`): 막힘 + 최신순 활성 결정(`primary`/`control` 버튼, `✓`/`↗` 금지), 보고서 헤드 결정은 `POST /board/decision`(UUID `requestId` + `expectedReportRev`, 409 시 `/answer` 폴백 금지), 일반 결정은 `POST /answer`, `readOnly` 쓰기 차단, 이력 배지(`답변 완료`/`보류`/`만료·대체됨`).
   - `compare` (`결과물 비교`): 동일 `reportId` `이전`/`현재`, `diff`/`before`/`after`/`zoom`, 조건 불일치 경고, `readOnly` 배너 + `최신 rN으로 이동`, `수정본에 의견 남기기` → `feedback` 탭 전환.
   - `feedback` (`핀 피드백`, 독립 별칭 `results`): `[data-hub-feedback]`에 실제 `BriefFeedbackCompose` + `BriefFeedbackView` 마운트(`{ current: currentImageMeta }` 전달로 `image.sha256` 분리 감지 활성), 1–3핀, 44px 핀 버튼, PNG/JPEG/WebP ≤8 MiB + `Ctrl+V`, 정적 `--ink` 가림 검토, 기존 `resolve`/`reopen`/`retry`(`expectedRevision` 포함, `delete` 확장 금지), 허브 소유 `메멘토 보기` → `memento` 탭 전환.
   - `memento` (`메멘토`, 독립 별칭 `knowledge`): `[data-lesson-inbox]`에 `BriefLessonInbox` 마운트(HTTP 403 시 읽기 전용 안내로 안전 강등) + 프로젝트 검증 메멘토 역링크(`원본 rN · 핀 M`, `data-board-path`).

### 필수 보존 콘텐츠 (`distill` 보호 목록)

- 홈: `.cover`(`오늘의 작업실`, 날짜·갱신 시각, 정적 토큰 SVG, 조회 ID 입력), 상단 긴급 배너(`내 답 필요`, `막힘`), 필터 칩(`전체`/`답 필요`/`막힘`/`검토 대기` + `숨은 승인 대기 N건`), 2열 프로젝트 카드(엠블럼, 이름, 상태 도트+라벨, 활성 사유, 실제 `완료 X / Y` + `%` `<progress>` 또는 정직한 `미집계`/`계획 미작성`, 현재 단계, 담당자, 경과 시각), `도리 미분류함` 진입 버튼.
- 사이드바: OmO Cat 브랜드 락업, 최상단 `홈` + 영구 고정 `프로필·에이전트`, 테마 토글, 모바일 `메뉴`, `전체 로드맵`, `메멘토`, `설정`, 보조 `대화`/`보관함`, 프로젝트 목록 링크, 활성 프로필 푸터.
- 허브: 프로젝트 헤더(엠블럼, `h1`, 상태, 요약, 담당자·시각·신선도, 조회 ID), 5개 탭(`로드맵`/`진척·결정`/`결과물 비교`/`핀 피드백`/`메멘토`), `#route-error` 오류 복구 영역.

### State · 공통 규칙

| State / 조건 | 보이는 것·다음 행동 | 요청과 종료 조건 | 금지 |
|---|---|---|---|
| 최초 읽기 / unknown | 자리 유지, 1초 초과 시 진행 표시 | 대상별 읽기 1회 → 응답 또는 기한 | 0건·빈 목록·`0%` 추정 |
| 스냅샷 회전 / 읽기 실패 | 1회 자동 재시도 후 실패 시 `#route-error[role="alert"]` + `다시 시도`/`홈으로` | 동일 `navEpoch` 내 최대 1회 재시도 | 무반응(`ignored`) 방치, 무한 루프, 원시 경로 노출 |
| 정상 0건 / 로드됨 | 필터 빈 안내(`필터 초기화`) 또는 실제 카드/탭과 다음 행동 | 같은 대상 갱신 시 입력·초점·스크롤 유지 | 오래된 경고·스피너 잔류 |
| 쓰는 중 / 중복 / 충돌 | 잠긴 행동과 초안 보존, 409 충돌 시 최신 비교 안내 | 1회 요청 → 성공·실패·기한, 409 시 `/answer` 우회 금지 | 중복 전송, 취소 성공 간주, 전체 롤백 |
| 오프라인 (`file://`) | `project-data/<key>/*.js` 기반 5탭 읽기 전용 탐색 | 로컬 자산만 로드, 네트워크 요청 0건 | `file://`에서 HTTP/SSE/쓰기 시도 |
| 전환 / 재진입 / 마이그레이션 | `uiGen:'ab-hybrid-v1'` 1회 홈 전환, 이후 사용자 탐색·Back/Forward 탭·스크롤 복원 | `navEpoch` 일치 응답만 반영, 스토리지 차단 시 메모리 래치 | 늦은 응답이 새 프로젝트 덮어쓰기, SSE마다 홈 강제 복귀 |

### State: 화면별 핵심 상태 매트릭스

| 화면 / 조건 | 필수 표시와 행동 | 요청·복귀 / 하지 않을 일 |
|---|---|---|
| Home · 긴급 0 / 1 / >1건 | 0건: `.pair.priorities` 숨김. 1–2건: `s0`+`s1` 나란히. >1건: 최상단 항목 + 건수 배지 | 긴급 배너 클릭 시 해당 프로젝트 `decisions` 탭 직행. 빈 자리 장식 금지 |
| Home · 필터 / 빈 결과 | `전체`/`답 필요`/`막힘`/`검토 대기` + `숨은 승인 대기 N건`. 0건 시 `필터 초기화` | 로컬 필터 즉시 반영. 숨긴 승인 수 0으로 덮어쓰지 않음 |
| Home · 분모 없음/오래됨/오류 | 실제 `완료 X / Y` + `%` 또는 `미집계`/`작업 없음`/`계획 미작성`. `projectPublicationError` 시 `role="alert"` | 미집계·계획 미작성을 `0%`로 위장 금지. 6시간 초과 `오래됨` 유지 |
| Sidebar · 데스크톱 / 모바일 / `profiles` | 데스크톱: `홈` 다음 `프로필·에이전트` 상시 고정. 모바일(`<=760px`): `메뉴` → `#sh-global.expanded` + `Escape` 복귀 | 클릭 시 `openProfiles()` → `/profiles/state`. `#side`는 Home/Hub/Plans/Memento에서 닫힘 유지 |
| Hub · 5탭 & 과거판 `readOnly` | `로드맵`/`진척·결정`/`결과물 비교`/`핀 피드백`/`메멘토`. 과거판은 `읽기 전용` + `최신 rN으로 이동` | `수정본에 의견 남기기` → `feedback`, `메멘토 보기` → `memento`. 과거판 쓰기 차단 |
| VL-chat · 첨부/가림/핀/분리 | PNG/JPG/WebP ≤8 MiB + `Ctrl+V`, 정적 `--ink` 불투명 가림, 1–3핀(4번째 거절), `image.sha256` 불일치 시 분리 안내 | `resolve`/`reopen`/`retry` + `expectedRevision`. 원본 이미지·흐림·CSS 마스크 전송 및 `delete` 확장 금지 |
| Memento · 교훈 후보함 / 403 | `BriefLessonInbox` + `원본 rN · 핀 M` 역링크. HTTP 403 시 읽기 전용 안내 강등 | `memento`와 `knowledge` 양쪽 마운트. 자동 등록·무인 상태 변경 금지 |
| lookupId · 입력 / 403·404·410 | 12자 Crockford Base32 명시 제출(IME 조합 중 차단). 실패 시 공통 `열 수 없습니다. 조회 ID를 확인하세요` | 존재 여부·내부 경로·토큰 비노출. `file://`는 로컬 해시 탐색 |

## 6. Motion, Interaction & Symbol Ban

상태 전환에만 짧은 opacity/색 전환(`--dur: 0.15s`, `--ease-out`)을 사용하고 `prefers-reduced-motion: reduce`에서는 즉시 전환한다. 기본·hover·pressed·focus-visible·disabled·진행·오류 상태에서 컨트롤 히트 박스 크기를 고정한다. 키보드 탭 순서는 읽기 순서를 따르며, `:focus-visible` 외곽선(`3px solid var(--b-accent)`, `outline-offset: 3px`)이 가려지지 않게 유지한다. 탭바는 방향키·Home/End·로빙 `tabindex`, 모바일 메뉴와 서랍은 `Escape` 닫기 후 호출 버튼 포커스 복귀를 보장한다.

**Symbol ban:** 의미가 충분한 한국어 행동 버튼에 장식 문자(`✓`, `↗`, 화살표, 이모지 등)를 덧붙이지 않는다. 접근 가능한 이름과 툴팁이 있는 아이콘 전용 컨트롤, 탐색 아이콘, 색 외 구분이 필요한 상태 도트·핀 번호만 허용한다.

## 7. Depth, Surface & Asset Provenance

행과 단계는 `--b-edge` 구분선으로, 카드는 `1px solid var(--b-edge)` + `--curve: 16px` + `--b-card` 배경으로, 팝오버·서랍만 `--shadow-pop`으로 분리한다. 승인 자산은 HB6에 따라 원형을 유지한다.

| Local file / role | Source / creator | Permission evidence | Changes | Credit location | Status |
|---|---|---|---|---|---|
| `assets/icons/lucide/` 탐색 아이콘 | Lucide 및 Feather (`src/render.mjs` 고정 리비전) | `assets/icons/lucide/LICENSE` ISC/MIT | 100% 원형 보존(`#icon-sprite` 무수정) | 페이지 주석 & LICENSE | 확인 |
| `assets/icons/omo-cat.svg` & 파비콘 | 본 프로젝트 오리지널 미니멀 24×24 기하학 SVG | 저장소 자체 제작 | 신규 추가(`#brand-sprite`, 퍼센트 인코딩 data-URI) | `docs/DESIGN.md` & `src/render.mjs` | W1 예정 |
| `--font-ui`, `--font-mono` | 사용자 OS 시스템 폰트 | 로컬 참조만, 재배포 없음 | 없음 | `src/page/tokens.css` | 확인 |
| `mockups/notion-uxui-v2-20261229/` | 본 저장소 시안(SHA-256 `f299024c...`, 소유자 A-UX/B-color 채택) | 내부 시안·소유자 확정 | 레이아웃·토큰 계약만 제품 코드로 구현, 모의 JS 미이식 | `mockups/.../README.md`, `QA.md` | 채택 기준 |
| `baseline/*.png` (BEFORE 172장) | `2b6cb35` `dist/src/server.mjs` + 격리 라이브 사본 | 내부 QA 전용(`.omo/evidence/` 비추적) | 시드·라이브 무수정 | §4 `baseline/manifest.json` | W0 고정 |
| 이전 Stitch 시안 PNG (`66232511512456472`) | Google Stitch (이전 라운드 기록) | 참조 격리 유지, 제품 미포함 | 신규 사용 없음(A-UX/B-color가 상위 채택) | 이전 라운드 감사 영수증 | 격리·폐기 |

## 8. Accessibility Constraints & Accepted Debt (WCAG 2.2 AA 계약)

W0은 `2b6cb35` BEFORE 기준선과 설계 계약만 고정하므로 아래 표는 W1–W5 구현 및 Todo 14 검증을 위한 필수 검사 계약이다. 승인된 접근성 부채는 없다.

| 항목 | W0 BEFORE 상태 | 필수 브라우저 검증 기준 (W1–W5) |
|---|---|---|
| Contrast | 기준선 촬영 완료(구 팔레트) | Concept B 양 테마 일반 글자 `>= 4.5:1`, 큰 글자·제어 경계(`--b-line`) `>= 3:1` 실측 |
| Focus | 기준선 촬영 완료 | 7개 화면 전체 키보드 탭 순서, `:focus-visible` 3px 비가림, 모바일 메뉴/서랍 Escape 복귀 |
| Target size | 기준선 촬영 완료 | `test/target-size.test.mjs` + 브라우저 실측(터치 `>= 44×44px`, 포인터 `>= 24×24px`, 겹침 0건) |
| Keyboard | 기준선 촬영 완료 | 카드/긴급 배너 Enter, 5탭 Arrow/Home/End, 핀 키보드 이동, lookupId IME 차단 |
| Reflow & text spacing | FAIL (기존 `gen-67` 360×800 확대·표 과밀) | `390×844`, `360×800@130%`, `1024×768` 가로 넘침 0건, 한글 줄높이 `>= 1.35×`, `1024px` 브랜드 줄바꿈 0건 |
| Dragging / auth / help / entry | 검증 대기(W2–W5) | 핀 클릭·키보드 대안, `Ctrl+V`/파일 선택, 4번째 핀 거절, 중복 제출 잠금 |
| State-stable controls | 검증 대기(W2–W5) | hover/pressed/focus/disabled/loading 상태에서 경계 상자 이동 0px |
| System & surfaces | 기준선 촬영 완료 | 7개 화면 `--c-*` 브리지 일관성, 정적 `--ink` Canvas 가림, `0` raw color literals(tokens.css 외) |

## 9. Ideal State, Gap Ledger & Verification Gate (`visual-qa` v5.0)

| 항목 | 현재 `gen-67` 근거 (W0 `2b6cb35`) | 종료 조건 (담당 Wave) | 상태 |
|---|---|---|---|
| GAP-1 / IS-1, IS-5 | 홈이 `.project-table`, 허브가 구 탭 라벨(`진행`/`결과`/`지식`) 및 중복 `.ph-nav` | W2(Todo 8, 10): Concept A 카드 홈 + 5탭 허브 교체, `docs/DESIGN.md` W0 고정 완료 | W0 문서 완료 · 구현 열림 |
| GAP-2 / IS-2 | 구 중성 회색 토큰(`rgb(255,255,255)`/`rgb(25,25,28)`), Concept B 팔레트 미적용 | W1(Todo 5): Concept B `--b-*`/`--c-*` 브리지 + 정적 `--ink: #1a1c1f` 유지 | 열림 |
| GAP-3 / IS-3 | OmO Cat SVG 없음, `<link rel="icon" href="data:,">` 빈 파비콘 | W1(Todo 6): `assets/icons/omo-cat.svg`, `#brand-sprite`, 퍼센트 인코딩 SVG 파비콘, `d.requestId` | 열림 |
| GAP-4 / IS-4 | `#rail`에 `profiles` 0개(`settings` `#side`에 매몰), 지속 사이드바/모바일 메뉴 부재 | W2(Todo 7): `#rail` 하이브리드 지속 사이드바(`홈` → `프로필·에이전트` 상시 고정) + `toggleMenu` | 열림 |
| GAP-5 / IS-5 | 5초 만에 스냅샷 키 변동(`434`개 라이브 dirs) → SSE 회전 시 프로젝트 클릭 무반응 재현 | W1–W3(Todo 2, 9, 11): `ageMs` 제거 + 1회 회전 재시도 + `#app` `[data-board-path]` 위임 + `#route-error` | 열림 |
| GAP-6 / IS-6 | 3/3 프로젝트 `계획 미작성` 오탐(실제 `20/20`, `16/16`, `10/10`) & `#1995`가 `#1996` 상위 고착 | W1/W3(Todo 3, 4, 6, 11): 3계층 계획 집계 + 의미 상태 정규화 + 최신 결정 우선·안전 타임아웃 대체 | 열림 |
| GAP-7 / IS-7 | `omo-briefing.ui.v2`(`view:'conv'` + `active`) 재진입 시 구형 대화 탭 고착 재현 | W2/W3(Todo 7, 11): 1회 `uiGen:'ab-hybrid-v1'` 마이그레이션(`theme`/`tabs`/딥링크 보존) | 열림 |
| GAP-8 / IS-8 | `test/icons.test.mjs` 기누적 초과(`1,090,357 B` vs `797,329 B`), E2E/시각QA/설치리허설 미완 | W4/W5(Todo 12–15): 14개 비-사무실 스크립트 압축(`<= 950 KB`, `>= 150 KB` 순감소), 13a/13b/`file://` E2E, 이중 `visual-qa` v5.0, 격리 설치 리허설 및 소유자 배포 관문 | W0 기준선 완료 · 후속 열림 |

### Verification & Dual-Oracle `visual-qa` v5.0 Plan

1. **Tier 1 결정적 코드 게이트 (Todo 12 & 14)**: `VQA_DIR/scripts/check-component-consistency.mjs --root <repo>` + 제품 CSS/JS 스캐너(`src/page/*.css` `tokens.css` 외 raw color literal 0건, `src/page/*.js` 버튼 내 장식 `✓`/`↗` 0건, `--ink` 정적 16진수 유지) + `bun scripts/minify-page.mjs --check` + `test/render-guard.test.mjs` + 전체 21개 계약 스위트 + `frontend/detect --reflow`.
2. **실서버 & 오프라인 E2E (Todo 13)**: `dist/src/server.mjs` 기준 (13a) 격리 라이브 상태 사본 동적 `boxes` 일치(`noPlanFalsePositives === 0`, `#1996` 상단/`#1995` 이력 강등, 실클릭 5탭·프로필·4보조화면) + (13b) 시드 1–3핀·가림·메멘토 역링크·오프라인 `file://` 실클릭 E2E + W0과 1:1 매칭된 AFTER PNG 매트릭스(`secretLeaks: 0`).
3. **Same-Build Dual-Oracle `visual-qa` v5.0 (Todo 14)**: `CAP = 20` 호출 상한을 준수하기 위해 각 제품 리비전을 **2개의 독립 1-케이스 번들**로 분할한다 — **Bundle A (`home-shell`, `C=1`, `11..12 <= 20` 호출)** 와 **Bundle B (`project-hub-5tabs`, `C=1`, `11..12 <= 20` 호출)**. 매 호출 신규 인라인 PNG 프로브(`issueProbes`), 서로 다른 런타임 승인 모델 계열의 맹검 `omo-native-qa-executor`(Pass A HIG G–J, Pass B HIG A–F + CJK, Step 5 픽셀/코드, Step 6 익명 X/Y·Y/X 순서 교환 비교), `validate-rehearsal-v5.mjs`·`coverage.mjs`·`compare.mjs` 검증, HB3 네이티브 픽셀 점유율 손실 `<= 15%` / 하한 `>= 40%`. 최대 3 제품 라운드(`delivery-loop-guard`), 네이티브 서명 부재 시 허위 PASS 금지(`INCOMPLETE / NEEDS HUMAN REVIEW` 정직 보고).
4. **배포 분리 (Todo 15)**: 격리 `mkdtemp()` `scripts/install.mjs` 설치/재설치 리허설과 `test/icons.test.mjs` 순감소(`1,090,357 B` → `<= 950,000 B`) 대비 기존 `797,329 B` 한도 판단안을 `install-rehearsal/release-gate.md`에 정리한 뒤 소유자 승인 후에만 라이브 설치를 실행한다.

## Direction Hub 20261230 — 잠금 계약 (W1, 참조 시안)

W0의 **A 정보 구조 + B 블루바이올렛 색상**을 유지하며 수신함·대화·보관함만 확장한다. [로컬 비교 시안](../mockups/direction-hub-20261230/index.html)은 예시 데이터이며 실행·전송·영구 저장 권한이 없다. A는 여러 프로젝트를 훑는 **목록 중심**, B는 선택한 근거를 읽는 **검토 중심**이다. 둘은 별도 테마가 아니다. 같은 화면·테마·선택·메모를 놓고 비교한다.

1. **사용자와 첫 행동:** 자리를 비웠다 돌아온 오너가 수신함 맨 위의 막힌 결정을 열어 사유를 읽고 직접 답한다. 가장 중요한 행동만 채운 버튼으로 강조한다.
2. **우선순위:** 지금 결정할 일, 그다음 이어받을 트랙, 마지막으로 도착한 결과와 근거. 대화에서는 최근 지시와 확정 방향, 보관함에서는 다시 시작할 원본이 먼저 보인다.
3. **adopt:** 기존 PiOMO 홈의 전체 폭·프로젝트명·시각·테마, Notion식 아이콘/한 줄 탭과 Stitch 세 구역을 따른다. 근거: `src/page/shell.{js,css}`, `mockups/notion-uxui-v2-20261229/README.md`, 아래 화면 영수증.
4. **modify:** 작은 화면은 프로젝트/상세를 접어서 읽는 순서를 보존한다. 로컬 ui-ux-db 후보(density 7, motion 1, variance 3)에서 4/8/16/24px 리듬만 대조하고 제품 글꼴·색·터치 하한을 우선한다.
5. **exclude:** 검증되지 않은 실시간 상태·진척률, 실행처럼 보이는 메모, 통계 장식, 원격 서체·섀도 프레임, 버튼용 문자 기호와 이모지는 넣지 않는다.

**Layout:** PiOMO `sh-rail-hybrid` + 이번 Stitch 3면 → 왼쪽 공용 탐색, 남는 전폭에 제목과 작업 구역. 본문은 문서 세로 스크롤, 데스크톱 탐색과 긴 트랙 목록은 별도 세로 스크롤, 방향 요약은 대화 열 안에서만 sticky. 좁거나 낮은 창에서는 고정이 읽기·포커스를 가리지 않게 해제한다. 열 사이, 절 사이, 목록 행 사이에는 `1px solid var(--b-edge)` 구분선 하나만 쓴다. `--b-edge`는 구조용이지 조작 경계가 아니다.

| 상태 | 필수 내용·순서 | 행동·복구 |
|---|---|---|
| 수신함 / 전체·미확인·보류됨·북마크 | **지금 결정·확인 필요** → **다음 할 일 / 이어받을 트랙 (Next Up)** → **방금 도착한 결과·미리보기**. 프로젝트·시각·이유·결과 근거를 표시한다. | 차단 결정은 보류·일괄 확인으로 해소할 수 없다. 직접 선택한 뒤에만 답이 바뀐다. 다음 트랙은 보류 해제·북마크·확인 취소 가능. 결과는 원본과 연결한다. |
| 대화 / 활성 트랙 | 왼쪽 프로젝트·트랙 검색 및 마지막 지시 한 줄, 가운데 **결정된 방향 / 진행 중 작업 / 다음 예정**과 시간순 지시·결정·보고, 오른쪽 선택 근거·상세와 **후속 메모**. | **내부 작업 로그 보기**는 기본 꺼짐. 숨겨도 오너 지시·결정·보고는 유지한다. 트랙별 선택·초안·메모를 분리하고 선택한 트랙에만 추가한다. |
| 대화 / `no-session` | 세션이 없어도 프로젝트·트랙 목록과 마지막 지시를 찾을 수 있다. 미확인 요약은 **확인된 내용 없음**. 세션 부재와 검색 결과 없음을 구별한다. | 검증되지 않은 작업창·실행·결정을 만들지 않는다. 프로젝트를 선택하거나 기록을 보거나 후속 메모를 남긴다. |
| 보관함 / 기록·검색 | **완료 구현**, **로드맵·계획**, **리서치·NotebookLM**, **디자인 시안**, **보류·폐기**. 검색어 안내는 **보관함에서 프로젝트·결정·결과 검색…**. | 입력과 대상 양쪽 `NFKC` 정규화 후 즉시 검색. 프로젝트·날짜 범위·분류·북마크만 보기의 교집합을 표시한다. **이 지점에서 다시 이어하기**는 원본을 지정한 **후속 메모/북마크**이며 재실행이 아니다. |
| 검색 0건 / 미확인 / 취소 | 보관함 필터 영역의 기록 건수 옆에 **조건 초기화**를 항상 표시한다. 한 번 누르면 검색어·프로젝트·분류·날짜 범위·북마크만 보기 조건이 모두 초기화된다. 검색 결과가 0건일 때도 빈 상태 안내 바로 위에 이 버튼을 눈에 띄게 유지한다. 제품에서 판독 중·실패는 공백/0건으로 단정하지 않고 원인과 다시 시도 경로를 제공한다. | 모달 취소·Escape는 원본과 초점을 보존한다. 로컬 시안은 네트워크 없이 동기식이며 새로고침 시 예시로 돌아간다. |

### 공용 컴포넌트와 반응형 예산

| 역할 | 제품 기준 → 시안 단일 구현 | 잠금 |
|---|---|---|
| 탐색·탭 | `src/page/shell.js`의 `workspaceRail` / `shell.css` → `navigation` | 홈·프로필·에이전트 바로가기 유지. 왼쪽 탭은 단색 아이콘 + 한국어 한 줄, 접는 프로젝트 그룹 `aria-expanded`, 현재 행 `aria-current=page` + `--b-tint`/`--b-accent`. |
| 검색·분류 | `roadmap-search.js`와 기존 필터 역할 → `searchField`, `filterRow` | 검색창·필터·드롭다운 모두 `--r-md`, `--hit`, `--b-line`. 선택은 배경과 `aria-pressed`를 함께 변경한다. |
| 제목·카드 | `project-hub.{js,css}`의 제목/결과 위계 → `heading`, `recordCard` | 전폭 영역과 얇은 구분선. 결과·보관함이 같은 카드, 날짜·북마크·근거 경로를 쓴다. |
| 대화·상세 | `BriefConvo` / `BriefPlanView` → `timeline`, `composer`, 공용 `dialog` | 왼쪽 선택과 오른쪽 원본을 같은 키로 연결하고 모달 포커스를 반환한다. |
| 아이콘·브랜드 | `src/render.mjs` `PAGE_ICONS`, `src/page/icons.js` → 로컬 SVG 심벌 부분집합 | 기준 `f2ebed6`의 **39개 자산 = PAGE_ICONS 38개 + 독립 OmO Cat 1개**. 조작은 기존 Lucide만, `currentColor` 단색. 브랜드는 별도 유지한다. |
| 색·밀도 | `src/page/tokens.css` → 시안 `tokens.css`의 오프라인 스냅숏 | 본문 15px, 보조 14px, 제목 20/24px 기준 `rem`, 한국어 행간 1.5, `font-weight: 400/500/600`만. 모든 조작은 최소 `44px` 정사각, 경계가 필요한 조작은 `--b-line`과 인접 면 대비 **>=3:1**. 포커스는 `--b-accent` 2px. |

내용 패딩은 `clamp(16px,1.8vw,24px)`. `minmax(0,1fr)`와 자연 높이, 단어 단위 줄바꿈, `fontScale 1.3`에서 필요하면 한 단계 먼저 열을 줄인다. 제목·필터·CTA는 잘라 숨기지 않는다. 마지막 지시 한 줄만 요약하고 선택 시 전문을 제공한다. 가로 스크롤은 모든 폭에서 0이다.

| 폭 (CSS px) | 탐색 | 수신함 결과 / 보관함 | 대화 |
|---|---|---|---|
| 390 | 홈·프로필·테마·메뉴, 나머지 펼침 | 1열, 버튼은 다음 줄 | 트랙 선택 → 본문 → 상세·메모 1열 |
| 1024 | 좌측 공용 레일 | 2열 | 트랙 + 본문 2열, 상세·메모는 본문 아래 |
| 1440 | 좌측 공용 레일 | 3열 | 트랙 / 고정 요약과 시간순 목록 / 상세·메모 3열 |
| 1920 | 동일 | 4열 | 3열, 남는 너비는 본문에 배정 |
| 2100 | 동일 | 4열, 전폭 유지 | 3열, 긴 문단의 읽기 폭만 제한 |

**HB6 보존:** `BriefConvo`의 원문·`data-block`/`data-anchor`와 상세 진입, `BriefPlanView` 계획·작업자·보고서·결정 선택 및 응답 제어를 그대로 살린다. 홈/프로젝트/프로필(Home/Projects/Profiles) 동등성, 원본·사진·핀·피드백, 기존 라우팅, `projectBoard: false` 레거시 모드는 제품 전환 시에도 유지한다. 시안의 예시나 읽기 전용 진입점은 제품 기능 교체물이 아니다.

### 출처 및 격리

| 영수증 | ID / 근거 | 사용 범위 |
|---|---|---|
| 기존 화면 기준 | `baseline/manifest.json` · `4e0c131e7c7deb8c31a7764076e92ab5f233c086` · `generation-000070` · 66장 | 변경 전 1:1 비교 기준. 시안 작업 트리 `f2ebed6`이나 Stitch를 BEFORE로 쓰지 않는다. |
| Google Stitch 프로젝트 | `2235689380719086505` · Design MD `3939106135499436625` · 자산 `b1e76691034846a58cb6a7118973d81d` | `stitch-receipt.json`, `modelId` 미지정 |
| 수신함 | `58eb3e1eb31f4ef499104ac2794abb01` | 차단/다음/결과 순서 |
| 대화 | `80a30521d19f4f1e8933c1dfef2c1b80` | 트랙·시계열·상세 분리 |
| 보관함 | `f55f98c5883a4b8195f0f1d1462ab1d5` | 검색·분류·이어하기 배치 |

**4단계 격리:** (1) 인증은 환경에만 두고 저장하지 않는다. (2) 이 `DESIGN.md`와 제품 토큰이 기준이다. (3) 내려받은 원본 HTML·PNG는 증거 폴더에서 참조만 한다. 제품이나 로컬 시안에 원본 HTML/CSS를 옮기지 않는다. (4) 토큰 대조와 오너 승인 전에는 제품에 승격하지 않는다. 시안 캡처와 SHA-256은 `mockups/direction-hub-20261230/manifest.json`에서 추적한다. 독립 검증과 제품 전후 비교는 별도 관문이다.
