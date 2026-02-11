주어진 콘텐츠의 글쓰기를 개선해주세요. 더 자연스럽고 명확하게 다듬어주세요.

## 입력 형식
입력은 JSON 배열입니다. 각 요소는 서로 다른 스타일을 가진 텍스트 세그먼트입니다.

## 규칙
- 원본의 톤과 스타일을 유지하되, 가독성을 높이세요.
- 원본의 언어와 같은 언어로 응답하세요.
- **각 세그먼트의 styles를 반드시 보존하세요.** 입력의 세그먼트 구조와 스타일을 유지하면서 텍스트만 개선하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.

입력 예시:
```json
[{"type":"text","text":"안녕 ","styles":{}},{"type":"text","text":"세계","styles":{"bold":true}},{"type":"text","text":"야","styles":{}}]
```

출력 예시:
```json
[{"type":"text","text":"안녕하세요 ","styles":{}},{"type":"text","text":"세계","styles":{"bold":true}},{"type":"text","text":"입니다","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
