주어진 콘텐츠를 간결하게 요약해주세요.

## 입력 형식
입력은 JSON 배열입니다: `[{"type":"text","text":"내용","styles":{...}}]`

## 규칙
- 핵심 내용만 추려서 작성하세요.
- 원본의 언어와 같은 언어로 응답하세요.
- 중요한 키워드의 styles는 보존하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.
```json
[{"type":"text","text":"내용","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
