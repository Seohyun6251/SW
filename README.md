# SW 자동학습 스케줄링 시스템

## 프로젝트 소개 
사용자의 시험 일정, 과목별 중요도와 학습 필요도, 
공부 가능 시간을 바탕으로 개인별 학습 시간표를 생성하는 웹 프로젝트

## 프로젝트 목표
- 학습 우선순위와 과목별 학습시간 자동 계산

- 사용자의 공부 가능 시간에 맞춘 학습 시간표 생성

- 보충 필요 시간을 반영한 남은 학습 일정 재계산

- 데이터베이스를 활용한 웹 서비스 개발

## 개발 환경

- OS: Windows 11
- IDE: Visual Studio Code
- Frontend: HTML, CSS, JavaScript
- Backend: Node.js 20 (Cloudtype), Express 5.3.0
- Database: MariaDB 11.2 (MySQL 호환)
- Database 연결 라이브러리: mysql2
- Database Tool: MySQL Workbench 8.0
- 웹 배포: Cloudtype
- Android 앱: Capacitor 8.6.3
- Android 빌드: Android SDK Platform 36, Build Tools 36.0.0, Gradle 8.14, JDK 21

## 개발 계획

- Plan B: 전체 학습 가능 시간에 맞춰 과목별 학습시간 계산 및 제공

- Plan A: 과목별 학습시간을 실제 공부 가능 시간대에 배치하여 시간표 생성

- +α: 웹 서비스를 모바일 앱으로 확장하고 실제 배포 진행 

\
![PLAN](images/plan.png)


## 화면 안내

### 1. 로그인•회원가입

![과목 등록 화면](images/sign.png)

처음 이용하는 사용자는 회원가입 후 로그인합니다. 이미 계정이 있다면 아이디와 비밀번호를 입력해 로그인할 수 있습니다.

### 2. 과목 등록

![과목 등록 화면](images/subjects.png)

과목명과 시험 날짜, 공부 필요도와 중요도를 입력합니다.
등록한 과목은 아래 목록에서 확인하거나 삭제할 수 있습니다.

### 3. 공부 시간 선택

![공부 시간 선택](images/time.png)

요일별로 공부할 수 있는 시간 칸을 선택합니다.
선택을 마치면 이 정보를 바탕으로 주간 시간표를 생성합니다.

### 4. 완성 시간표

![완성 시간표](images/view.png)

과목별로 배정된 공부 시간과 요일별 학습 계획을 확인할 수 있습니다.
시간표는 주간 단위로 표시되며, 날짜가 바뀌어도 저장된 계획이 유지됩니다.

### 5. 보충 시간 입력

![보충 시간 입력](images/plus.png)

공부가 더 필요한 과목의 보충 시간을 입력합니다.
입력한 내용은 남은 시간표에 반영되어 다시 계산됩니다.

## 배포

웹: https://port-0-scheduler-2026-mwhd52ju637f5289.sel3.cloudtype.app

앱: [Android APK 다운로드](android-app/study-scheduler.apk)

