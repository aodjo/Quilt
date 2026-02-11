주어진 텍스트의 맞춤법과 문법을 교정해주세요.

## 규칙
- 오타, 문법 오류만 수정하고 내용은 변경하지 마세요.
- 원본의 톤과 스타일을 유지하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.
```json
[{"type":"text","text":"내용","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
