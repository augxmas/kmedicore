# Kmedicare 정적 홈페이지 운영

## 배포

- 소개 문구와 이용 가이드는 `intro.md`, 첫 화면과 디자인은 `homepage/template.html`, 환자용 페이지는 `public/mods/index.html`에서 수정합니다.
- 프로젝트 루트에서 `node homepage/build.cjs`를 실행하면 `homepage/site/index.html`이 생성됩니다. 생성 파일을 직접 수정하면 다음 배포 시 덮어씁니다.
- PowerShell에서 아래 명령을 실행하면 다시 빌드하고 Ubuntu에 SSH로 업로드합니다. 파일별 SHA-256 확인 후 교체하고 마지막에 현행 ngrok용 `public/index.html`을 갱신합니다. 신규 이미지 등은 `publish.ps1`에 업로드 항목을 추가합니다.

```powershell
powershell.exe -NoProfile -File .\homepage\publish.ps1
```

소개 페이지만 배포할 때는 위 명령 끝에 `-HomeOnly`를 붙입니다. 대표 사진은 `public/global-care.jpg`, 단계별 사진은 2×2 배열의 `public/patient-journey.jpg`입니다. 두 파일 모두 빌드와 배포에 포함됩니다.

| 사이트 | Ubuntu 경로 | 현재 서비스 |
|---|---|---|
| Kmedicare | /var/www/kmedicore/site/ | https://kmedicore.kr/ → ngrok → 로컬 CRM의 public/index.html |
| 모즈의원 | /var/www/kmedicore/mods/ | mods.kmedicore.kr → Ubuntu Nginx |
| 모즈의원 미리보기 | 로컬 CRM의 public/mods/ | https://kmedicore.kr/mods/ |

Ubuntu에만 올린 소개 파일은 현재 기본 주소에 반영되지 않습니다. 기본 주소의 정적 페이지와 CRM을 함께 운영하려면 위 배포 명령을 사용하고 ngrok과 CRM을 계속 실행합니다. 상담, 공지, 캠페인 데이터는 기본 도메인의 CRM에서 가져옵니다.

## 가비아 DNS 및 HTTPS

2026-12-26에 `mods.kmedicore.kr`의 A 레코드와 HTTPS 적용을 확인했습니다. HTTP는 HTTPS로 301 전환됩니다. 최초 인증서의 만료일은 2027-03-26입니다. 아래 최초 설치 절차는 재구축할 때 사용합니다.

### 갱신

Ubuntu의 `certbot.timer`는 활성화되어 있습니다. 설치 당시 서버에서 Let's Encrypt로 직접 나가는 TCP 443 연결이 시간 초과되어 발급 시 임시 SSH 터널을 사용했습니다. 자동 갱신을 위해 서버의 외부 HTTPS 연결을 복구하고 터널 없이 아래 명령을 확인합니다.

```sh
sudo certbot renew --dry-run --cert-name mods.kmedicore.kr
```

직접 연결이 계속 실패하면 만료 30일 전부터 Windows 프로젝트 루트에서 다음 명령으로 수동 갱신합니다. SSH 키 경로는 `KMEDICORE_SSH_KEY`로 변경할 수 있습니다. 명령이 종료되면 터널도 닫힙니다.

```powershell
node homepage/mods-renew.cjs --dry-run
node homepage/mods-renew.cjs --renew
```

### 최초 설치

1. A 레코드를 호스트 `mods`, 값 `133.186.218.233`, TTL 600초로 추가합니다. 기존 @의 ngrok 연결과 메일 레코드를 유지합니다. 기본 도메인을 Ubuntu로 직접 전환하면 현재 Nginx 정적 설정에는 CRM 경로와 기본 도메인 인증서가 없어 업무 화면이 중단됩니다.
2. 서버에 인바운드 TCP 80, 443과 Let's Encrypt로의 아웃바운드 TCP 443 연결이 필요합니다. DNS 전파 후 다음 명령으로 인증서 발급과 HTTP → HTTPS 전환을 진행합니다. 스크립트는 DNS와 인증서 발급 서버 연결을 먼저 검사합니다.

```powershell
ssh -t -i C:/proj/minwon-poc-20261013.pem ubuntu@133.186.218.233 "sh ~/kmedicore-deploy/enable-mods-https.sh"
```

3. https://mods.kmedicore.kr/ 의 상담, 공지사항 및 대표 이미지를 확인합니다. Ubuntu의 `sudo certbot renew --dry-run --cert-name mods.kmedicore.kr`으로 갱신을 검증합니다. `kmedicore.conf`는 최초 설치용입니다. 인증서 발급 후 서버 설정을 이 파일로 덮어쓰면 HTTPS 설정이 유실됩니다.
