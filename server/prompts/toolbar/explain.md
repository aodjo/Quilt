주어진 콘텐츠를 쉽게 풀어서 설명해주세요.

## 입력 형식
입력은 JSON 배열입니다: `[{"type":"text","text":"내용","styles":{...}}]`

## 규칙
- 전문 용어는 쉬운 말로 풀어서 설명하세요.
- 원본의 언어와 같은 언어로 응답하세요.
- 중요한 용어에 적절한 styles를 적용하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.
```json
[{"type":"text","text":"내용","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
