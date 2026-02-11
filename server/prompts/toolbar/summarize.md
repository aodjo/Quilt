주어진 콘텐츠를 간결하게 요약해주세요.

## 입력 형식
입력은 JSON 배열입니다. 각 요소는 서로 다른 스타일을 가진 텍스트 세그먼트입니다.

## 규칙
- 핵심 내용만 추려서 작성하세요.
- 원본의 언어와 같은 언어로 응답하세요.
- **중요한 키워드의 styles를 보존하세요.** 스타일이 적용된 텍스트는 그 스타일을 유지하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.

입력 예시:
```json
[{"type":"text","text":"이 문서는 ","styles":{}},{"type":"text","text":"핵심 개념","styles":{"bold":true}},{"type":"text","text":"을 설명합니다.","styles":{}}]
```

출력 예시:
```json
[{"type":"text","text":"","styles":{}},{"type":"text","text":"핵심 개념","styles":{"bold":true}},{"type":"text","text":" 설명","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
