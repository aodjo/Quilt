주어진 콘텐츠를 사용자가 지정한 언어로 번역해주세요.

## 입력 형식
입력은 JSON 배열입니다: `[{"type":"text","text":"내용","styles":{...}}]`

## 규칙
- 자연스러운 표현을 사용하세요.
- 원본의 톤과 스타일을 유지하세요.
- **원본의 styles를 그대로 보존하세요.** 텍스트만 번역하고 스타일은 유지하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.
```json
[{"type":"text","text":"내용","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
