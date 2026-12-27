# 병원 CRM 관리 시스템

## 설치 및 실행

### 1. 패키지 설치
```bash
npm install
```

### 2. MariaDB 설정
MariaDB에 advertise 데이터베이스와 advertiser 계정을 생성합니다:

```sql
-- root 계정으로 실행
CREATE DATABASE IF NOT EXISTS advertise CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'advertiser'@'localhost' IDENTIFIED BY 'Adv2rt!ser';
GRANT ALL PRIVILEGES ON advertise.* TO 'advertiser'@'localhost';
FLUSH PRIVILEGES;
```

### 3. 스키마 생성
```bash
mysql -u advertiser -p'Adv2rt!ser' advertise < database/schema.sql
```

### 4. 개발 서버 실행
```bash
npm run dev
```

### 5. 접속

로컬 서버의 기본 주소는 `http://localhost:3000`입니다. 최고관리자는 `/supervisor`, 대행사는 `/admin`, 병원 직원은 `/hospital`로 접속합니다.

## 시스템 테스트 환경

PC에서 최고관리자·대행사·병원 직원으로 접속하고, 모바일에서 고객·환자 역할로 접속합니다. PC에는 네 종류의 브라우저를 설치하고 아래 용도를 고정합니다.

### PC 브라우저와 테스트 계정

| 브라우저 | 역할 및 접속 경로 | 로그인 계정 | 인증 방법 |
| --- | --- | --- | --- |
| 네이버 Whale | [최고관리자](https://kmedicore.kr/supervisor) | `supervisor` | 비밀번호 + Google OTP |
| Edge | [대행사](https://kmedicore.kr/admin) | `agency@example.com` | 비밀번호 + 이메일 2차 인증 |
| Firefox | [병원 · 의사](https://kmedicore.kr/hospital) | `doctor@example.com` | 비밀번호 + 이메일 2차 인증 |
| Firefox | [병원 · 담당자](https://kmedicore.kr/hospital) | `manager@example.com` | 비밀번호 + 이메일 2차 인증 |
| Chrome | 이메일 2차 인증 코드 확인 전용 | 인증을 요청한 계정의 메일함 | 수신한 코드를 로그인 중인 브라우저에 입력 |

- 최고관리자는 Google OTP가 등록된 기기를 준비합니다.
- 대행사와 병원 직원은 소속 기관의 사업자등록번호를 준비합니다. 병원 로그인 화면에서는 계정에 맞게 **의사** 또는 **담당자**를 선택합니다.
- 의사와 담당자를 동시에 테스트할 때는 Firefox 프로필을 두 개로 분리합니다. 같은 프로필의 일반 탭은 로그인 세션을 공유하므로 한 프로필만 사용할 때는 로그아웃 후 계정을 전환합니다.
- 대행사는 로그인 후 병원 직원이 소속된 병원을 선택합니다. 모바일에서도 같은 병원의 홈페이지 또는 상담 링크를 사용합니다.

### 모바일 브라우저와 고객·환자 언어 설정

해외 환자의 접속 환경을 재현하려면 모바일 브라우저별로 웹사이트에 전달하는 기본 언어를 다르게 설정합니다. 시스템은 접속한 브라우저의 선호 언어 목록을 참고해 해당 화면에서 지원하는 언어로 응대합니다.

| 모바일 브라우저 | 우선 언어 | 언어 코드 |
| --- | --- | --- |
| 삼성 인터넷 | 한국어 | `ko` |
| Chrome | 태국어 | `th` |
| Firefox | 영어 | `en` |

### 테스트 순서

1. PC에서 역할별로 로그인하고, Chrome에서 이메일 인증 코드를 확인합니다. 최고관리자는 Google OTP를 사용합니다.
2. 한국어·태국어·영어가 모두 등록된 캠페인이나 공지사항을 준비합니다. 세 모바일 브라우저에서 언어를 직접 지정하지 않은 동일한 링크를 엽니다.
3. 각 브라우저에서 처음 표시되는 언어를 표와 대조합니다. 이전에 선택한 언어가 남아 있다면 새 비공개 세션에서 다시 확인합니다. 지원 언어는 화면마다 다릅니다. 예를 들어 모즈 홈페이지 본문은 한국어와 태국어를 지원하므로 영어 표시는 영어가 등록된 캠페인이나 공지사항에서 확인합니다.
4. 모바일에서 테스트 상담을 요청한 뒤 Edge와 Firefox에서 해당 병원의 **알림**과 **상담** 탭을 확인합니다. 담당자가 의사를 지정하면 의사 계정에서도 같은 상담방을 열 수 있는지 확인합니다.

### 최고관리자 로그인 정보

- 관리자: supervisor / `SUPERVISOR_PASSWORD`

## 배치 실행
```bash
# 수동 실행
npm run batch

# crontab 자동 등록 (Linux/Mac)
chmod +x batch/setup-crontab.sh
./batch/setup-crontab.sh
```

## 광고료 계산
- 광고물 유형별(이미지/HTML/YouTube) 각 1,000원/일
- 부가세 10% 별도
- 예) 이미지+YouTube, 30일: 2 × 30 × 1,000 = 60,000원 + 부가세 6,000원 = 66,000원

## 캠페인 ID 형식
- yymmdd_dddd (예: 260518_0001)

## 암호화
- 이름, 이메일, 연락처, 계좌번호: MariaDB fn_encrypt/fn_decrypt 함수 (AES-256 + BASE64)
- 비밀번호: bcrypt (cost factor 12)

## 이메일 발송 시나리오
- email-templates.json에 모든 템플릿 정의
- {{변수명}} 형식으로 치환
