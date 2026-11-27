# 강서구 15-1 시뮬레이터 자료

## 시간표와 정류장 순서

| 시행일 | 하단역 방면 터미널 출발 | 에코델타 방면 하단역 출발 |
| --- | --- | --- |
| 2025-10-30 | 27회, 06:10-22:00 | 27회, 06:50-22:30 |
| 2026-03-20 | 24회, 06:20-22:15 | 24회, 07:03-22:53 |

두 원본의 출발시각 102개를 전사한 뒤 OCR 결과 및 이미지와 대조했다. 3월 이미지의 18시 행에 인쇄된 강서초등학교 출발 분 값 `5`는 18:05로 기록했다. 원본은 두 시기 모두 평일과 주말에 같은 시간표를 안내한다. [연장 전 시간표 JPEG](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524B31E5B4C08EE80497EAD53292B02F5B3&fileSn=021600BA8EE448329209E62409851956), [3월 시간표 ZIP의 `15-1번.jpg`](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524808972DE609837A2F701BA66F457822E&fileSn=CDA815D2C764BAF699DAF894ED392877)

`stops`와 `legs`는 3월 하단역 방면 순서다. 연장 전에는 `stops[2]` 에코델타e편한세상·푸르지오에서 출발한다. 연장 후에는 `stops[0]` 강서초등학교에서 출발한다. 현행 디에트르더퍼스트 정류장과 하단역 반대편 승강장은 3월 노선의 정류장 목록에서 제외했다. [연장 전 노선도 PDF 2쪽](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524B31E5B4C08EE80497EAD53292B02F5B3&fileSn=125EB0AE64ED2AE7001CFD6CFA9E31E8), [3월 노선도 ZIP의 `강서15-1 노선도.jpg`](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524808972DE609837A2F701BA66F457822E&fileSn=021600BA8EE448329209E62409851956)

## 정류장 좌표

하단역 방면 BIMS 정류장 순서에서 ID를 확인하고 TAGO 좌표를 연결했다. `lon`과 `lat`는 WGS84다. 12개 대표점은 현행 BIMS 정류소 좌표와 2m 이내에서 일치했다. 아래 두 지점은 시점 또는 출처에 따라 차이가 있다. [BIMS 정류장 순서](https://bus.busan.go.kr/busanBIMS/mobile/webApp/page/busInfo/busNumbResult.asp?line_id=2100051191&line_name=%B0%AD%BC%AD%B1%B815-1), [BIMS 정류소 좌표](https://bus.busan.go.kr/busanBIMS/Ajax/busLineList.asp?optBusNum=2100051191)

- 에코델타수자인은 2025-10-31 TAGO 좌표 `[128.9153141, 35.13918512]`를 사용했다. 2026-11-09 TAGO 및 현행 BIMS의 좌표는 같은 노선 선형에서 약 134m 떨어져 있다. 3월 당시 승강장 위치를 확인할 수 있는 좌표 원본은 확보하지 못했다. [2025년 TAGO CSV 보존본](https://bus.harudiary.com/datasets/locations/), [2026년 TAGO CSV](https://www.data.go.kr/data/15067528/fileData.do)
- 청량사교차로는 2025년과 2026년 TAGO에 공통으로 기록된 `[128.91953147, 35.11449329]`를 사용했다. 현행 BIMS 정류소 좌표는 같은 도로에서 약 85m 떨어져 있다. [2025년 TAGO CSV 보존본](https://bus.harudiary.com/datasets/locations/), [2026년 TAGO CSV](https://www.data.go.kr/data/15067528/fileData.do), [BIMS 정류소 좌표](https://bus.busan.go.kr/busanBIMS/Ajax/busLineList.asp?optBusNum=2100051191)

## 도로 경로

현행 BIMS의 하단역 방면 좌표열을 강서초등학교부터 하단역까지 잘랐다. 각 승강장에 가장 가까운 점에서 선을 분할하고, 최대 12.6m의 짧은 연결선으로 승강장과 이어 각 구간의 끝을 맞췄다. 연장 전 지도와 공통 구간의 주요 회전 및 을숙도 횡단을 비교했다. 13개 구간 합계는 약 13.35km이며, 연장 전 11개 구간은 약 12.07km다. 3월 당시 차로와 반대 방향의 승강장·회차 경로는 이 선형으로 근사한다. [BIMS 노선 좌표열](https://bus.busan.go.kr/busanBIMS/Ajax/busLineCoordList.asp?busLineid=%B0%AD%BC%AD%B1%B815-1), [연장 전 노선도](https://www.bsgangseo.go.kr/common/file/download.do?atchFileId=54B6090FACD029227AF72E8B76714524B31E5B4C08EE80497EAD53292B02F5B3&fileSn=125EB0AE64ED2AE7001CFD6CFA9E31E8)
