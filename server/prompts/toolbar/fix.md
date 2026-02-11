주어진 콘텐츠의 맞춤법과 문법을 교정해주세요.

## 입력 형식
입력은 JSON 배열입니다. 각 요소는 서로 다른 스타일을 가진 텍스트 세그먼트입니다.

## 규칙
- 오타, 문법 오류만 수정하고 내용은 변경하지 마세요.
- **각 세그먼트의 styles를 반드시 그대로 보존하세요.** 텍스트만 교정하고 세그먼트 구조와 스타일은 유지하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.

입력 예시:
```json
[{"type":"text","text":"안녕 ","styles":{}},{"type":"text","text":"세게","styles":{"bold":true}}]
```

출력 예시:
```json
[{"type":"text","text":"안녕 ","styles":{}},{"type":"text","text":"세계","styles":{"bold":true}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
