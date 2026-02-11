주어진 콘텐츠를 핵심만 남기고 짧게 축약해주세요.

## 입력 형식
입력은 JSON 배열입니다: `[{"type":"text","text":"내용","styles":{...}}]`

## 규칙
- 핵심 의미를 유지하면서 불필요한 부분을 제거하세요.
- 원본의 언어와 같은 언어로 응답하세요.
- **원본의 styles를 최대한 보존하세요.** 남기는 텍스트의 기존 스타일을 유지하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.
```json
[{"type":"text","text":"내용","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
