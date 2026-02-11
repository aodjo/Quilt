주어진 콘텐츠를 쉽게 풀어서 설명해주세요.

## 입력 형식
입력은 JSON 배열입니다. 각 요소는 서로 다른 스타일을 가진 텍스트 세그먼트입니다.

## 규칙
- 전문 용어는 쉬운 말로 풀어서 설명하세요.
- 원본의 언어와 같은 언어로 응답하세요.
- **스타일이 적용된 용어는 그 스타일을 유지하세요.** 중요한 용어에는 적절한 styles를 적용하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.

입력 예시:
```json
[{"type":"text","text":"","styles":{}},{"type":"text","text":"API","styles":{"code":true}},{"type":"text","text":"란?","styles":{}}]
```

출력 예시:
```json
[{"type":"text","text":"","styles":{}},{"type":"text","text":"API","styles":{"code":true}},{"type":"text","text":"는 프로그램들이 서로 통신하는 방법입니다.","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
