# 강서구 15-1 시뮬레이터 자료

## 시간표와 정류장 순서

| 시행일 | 하단역 방면 터미널 출발 | 에코델타 방면 하단역 출발 |
| --- | --- | --- |
| 2025-10-30 | 27회, 06:10-22:00 | 27회, 06:50-22:30 |
| 2026-03-20 | 24회, 06:20-22:15 | 24회, 07:03-22:53 |

두 원본의 출발시각 102개를 전사한 뒤 OCR 결과 및 이미지와 대조했다. 3월 이미지의 18시 행에 인쇄된 강서초등학교 출발 분 값 `5`는 18:05로 기록했다. 원본은 두 시기 모두 평일과 주말에 같은 시간표를 안내한다. [연장 전 시간표 JPEG](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524B31E5B4C08EE80497EAD53292B02F5B3&fileSn=021600BA8EE448329209E62409851956), [3월 시간표 ZIP의 `15-1번.jpg`](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524808972DE609837A2F701BA66F457822E&fileSn=CDA815D2C764BAF699DAF894ED392877)

`stops`와 `legs`는 3월 하단역 방면 순서다. 연장 전에는 `stops[2]` 에코델타e편한세상·푸르지오에서 출발한다. 연장 후에는 `stops[0]` 강서초등학교에서 출발한다. 현행 디에트르더퍼스트 정류장과 하단역 반대편 승강장은 3월 노선의 정류장 목록에서 제외했다. [연장 전 노선도 PDF 2쪽](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524B31E5B4C08EE80497EAD53292B02F5B3&fileSn=125EB0AE64ED2AE7001CFD6CFA9E31E8), [3월 노선도 ZIP의 `강서15-1 노선도.jpg`](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524808972DE609837A2F701BA66F457822E&fileSn=021600BA8EE448329209E62409851956)

현행 부산 버스정보관리시스템의 노선 ID `2100051191` 원본 응답에는 녹산 소속 마을버스, 디에트르더퍼스트–하단역, 첫차 06:20, 막차 22:15, 배차간격 40분이 표시된다. 강서구 운행정보의 2025년 11월 기록과 집계 시점이 다르다. [현행 노선과 방향별 정류소](https://bus.busan.go.kr/busanBIMS/mobile/webApp/page/busInfo/busNumbResult.asp?line_id=2100051191&line_name=%B0%AD%BC%AD%B1%B815-1), [차량·노선 원본 대조](../research/02-vehicle.md)

## 정류장 좌표

하단역 방면 BIMS 정류장 순서에서 ID를 확인하고 TAGO 좌표를 연결했다. `lon`과 `lat`는 WGS84다. 12개 대표점은 현행 BIMS 정류소 좌표와 2m 이내에서 일치했다. 아래 두 지점은 시점 또는 출처에 따라 차이가 있다. [BIMS 정류장 순서](https://bus.busan.go.kr/busanBIMS/mobile/webApp/page/busInfo/busNumbResult.asp?line_id=2100051191&line_name=%B0%AD%BC%AD%B1%B815-1), [BIMS 정류소 좌표](https://bus.busan.go.kr/busanBIMS/Ajax/busLineList.asp?optBusNum=2100051191)

- 에코델타수자인은 2025-10-31 TAGO 좌표 `[128.9153141, 35.13918512]`를 사용했다. 2026-11-09 TAGO 및 현행 BIMS의 좌표는 같은 노선 선형에서 약 134m 떨어져 있다. 3월 당시 승강장 위치를 확인할 수 있는 좌표 원본은 확보하지 못했다. [2025년 TAGO CSV 보존본](https://bus.harudiary.com/datasets/locations/), [2026년 TAGO CSV](https://www.data.go.kr/data/15067528/fileData.do)
- 청량사교차로는 2025년과 2026년 TAGO에 공통으로 기록된 `[128.91953147, 35.11449329]`를 사용했다. 현행 BIMS 정류소 좌표는 같은 도로에서 약 85m 떨어져 있다. [2025년 TAGO CSV 보존본](https://bus.harudiary.com/datasets/locations/), [2026년 TAGO CSV](https://www.data.go.kr/data/15067528/fileData.do), [BIMS 정류소 좌표](https://bus.busan.go.kr/busanBIMS/Ajax/busLineList.asp?optBusNum=2100051191)

## 도로 경로

현행 BIMS의 하단역 방면 좌표열을 강서초등학교부터 하단역까지 잘랐다. 각 승강장에 가장 가까운 점에서 선을 분할하고, 최대 12.6m의 짧은 연결선으로 승강장과 이어 각 구간의 끝을 맞췄다. 연장 전 지도와 공통 구간의 주요 회전 및 을숙도 횡단을 비교했다. 13개 구간 합계는 약 13.35km이며, 연장 전 11개 구간은 약 12.07km다. 3월 당시 차로와 반대 방향의 승강장·회차 경로는 이 선형으로 근사한다. [BIMS 노선 좌표열](https://bus.busan.go.kr/busanBIMS/Ajax/busLineCoordList.asp?busLineid=%B0%AD%BC%AD%B1%B815-1), [연장 전 노선도](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524B31E5B4C08EE80497EAD53292B02F5B3&fileSn=125EB0AE64ED2AE7001CFD6CFA9E31E8)

## 차량 배정과 모의 탑승 상한

강서구 마을버스 운행정보의 2025-11-14 기준 `강서15-1` 원본 행에는 녹산버스, 운행차량 3대, 예비차 0대, 배차간격 35분이 기록돼 있다. 운행거리 원문은 `24`이며 개통기 노선의 왕복 약 24km와 부합한다. 원본 열에는 단위와 왕복 여부가 표시되지 않는다. 2025년 10월 개통 안내의 배정 대수도 3대이며 차종은 중형 전기 저상버스다. `network.json`의 `fleet.operationRecord`는 11월 원본 행에서 가져왔다. 시뮬레이터는 개편 전후 모두 3대를 사용하고 모두 에코델타 쪽에 배치해 시작한다. 차량당 32명은 모의 탑승 상한이며 개별 차량의 등록 정원은 미확인이다. [강서구 마을버스 운행정보](https://www.data.go.kr/data/15006063/fileData.do), [부산시 개통 보도자료](https://www.busan.go.kr/nbtnewsBU/1703610), [부산시 영문 본문의 배정표](https://www.busan.go.kr/eng/ai-translated-press-releases/1703620), [차량 조사](../research/02-vehicle.md)

## 구간 주행시간 추정

`legCruiseKmh`는 `legs`와 같은 순서의 13개 구간별 모의 순항속도(km/h)다. 배경 지도 보강 전 OpenStreetMap 도로 선형과의 겹침에서 간선 계열 28km/h, 이면 계열 18km/h, 미매칭 25km/h를 적용하고, 같은 순번인 두 방향의 종점 출발 시각 차이로 운행 가능성을 점검했다. 부산시 원본에서 2026-10-31(토) 07:00-09:00 하구둑 동측과 하단교차로 사이의 도로 차량 속도 중앙값은 양방향 모두 34.5km/h였다. 낙동남로의 세부 후보 구간은 하단 방면 35km/h, 반대 방면 33.5km/h다. 관측은 하루의 도로 전체 차량 집계이며 방향·구간별로 시계열이 중복되고 링크 형상도 제공되지 않아, 기존 모의 버스 속도의 대조 근거로 사용했다. [세부 도로 속도](https://www.data.go.kr/data/15041721/fileData.do), [구간 속도](https://www.data.go.kr/data/15041717/fileData.do), [구간 주행시간 조사](../research/03-speed.md)

## 정류장별 승하차와 모의 수요

2025년 부산시 연간 원본의 `강서구15-1` 교통카드 이용은 8,919건이다. 개통일 2025-10-30부터 2025-12-31까지의 63달력일로 나누면 하루 141.57건이다. 종일 노선 집계이며 정류장·방향·시간대 구분은 없다. 2023년 정류장별 30분 승하차 원본에는 이 노선의 행이 없고, 부산 버스정보관리시스템의 저장된 마을버스 조회에도 유효한 노선·정류장 행이 없다. 시뮬레이터의 보통 수요 100명은 07:00-09:00 하단역 방면 가상 승객으로 세 운행안에 공통 적용한다. [정류장별 승하차 파일](https://www.data.go.kr/data/15123610/fileData.do), [노선별 연간 이용 파일](https://www.data.go.kr/data/15095329/fileData.do), [부산 대중교통데이터](https://bus.busan.go.kr/busanBIMS/bus_info/data_line.asp), [승하차 조사](../research/01-ridership.md)

## 연장 전 추가 도보 추정

개편 전 두 연장 정류장 출발 승객은 에코델타e편한세상·푸르지오까지 이동한 뒤 승차하는 것으로 모형화한다. 최신 OpenStreetMap의 보행로·일반도로 연결과 접근 태그를 확인했다. 목적지의 가까운 도로에는 공사 태그가 있으며, 이를 제외하면 기존 출발 정류장을 연결할 수 있는 가장 가까운 선형까지 약 168m가 남는다. 두 경로 모두 실제 보행 미확인이다. `stops[].beforeWalk`은 부산 버스정보관리시스템 노선 선형으로 보완한 기존 추정값과 초속 1m를 사용한다. 강서초등학교 약 1,290m·21.5분, 에코델타더베르힐·중흥 약 761m·12.7분이다. 시속 4km와 초속 1m의 대조 및 공사 도로가 열렸다고 가정한 민감도는 보행 보고서에 있다. [연장 정류장 도보 조사](../research/04-walk.md), [OpenStreetMap 자료](https://www.openstreetmap.org/copyright), [부산 버스정보관리시스템 노선 좌표열](https://bus.busan.go.kr/busanBIMS/Ajax/busLineCoordList.asp?busLineid=%B0%AD%BC%AD%B1%B815-1)

## 배경 지도와 3D 건물

배경 도로·수계·건물 윤곽은 OpenStreetMap 자료다. 2026-11-27 확보한 세 원본의 건물과 도로를 기존 배경에 대조했다. 원본의 고유 건물 윤곽 92개 중 32개는 기존 건물과 일치했고 60개는 새로 추가했다. 추가분 55개는 등록된 층수에 층당 3.1m를 곱한 표현 높이이며 5개는 기본 10m다. 대조된 기존 건물 32개의 저장 높이는 새 태그의 환산값과 같았다. 세 원본에 건물 `height` 태그는 없고 공식 건축물 높이 원본도 확보하지 못했다. 갱신에 사용한 원본 해시와 건물별 근거는 `background.json`의 `source.osmOverlay`에 기록했다. [OpenStreetMap 자료](https://www.openstreetmap.org/copyright), [건물 높이 조사](../research/05-buildings.md)

건물은 1,775개에서 1,835개로 늘고, 10m 건물 비율은 91.89%에서 89.16%로 바뀌었다. 반경 500m 안에서 호반써밋은 0개에서 9개, 강서경찰서는 0개에서 3개로 보강했다. 강서초등학교와 에코델타더베르힐·중흥 정류장 반경 500m에는 제공 원본에 건물 외곽선이 없었다. 에코델타e편한세상·푸르지오 주변 25개는 기존 지도와 일치했다. 배경 도로에는 간선 선형 4개와 이면·보행 선형 176개를 더했다. 이면·보행 선형 중 5개는 북쪽 원본의 요청 경계 안에 정점이 있다. 보행 경로는 도로 배경과 별도로 OpenStreetMap 연결 관계와 접근 태그로 검증했다. 파일은 605,124바이트에서 652,741바이트로 늘었다. [범위·중복 검사](../research/05-buildings.md), [보행 경로 검사](../research/04-walk.md)
