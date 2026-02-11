주어진 텍스트를 더 상세하고 풍부하게 확장해주세요.

## 규칙
- 원본의 의미를 유지하면서 설명과 예시를 추가하세요.
- 원본의 톤과 스타일을 유지하세요.
- 원본의 언어와 같은 언어로 응답하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.
```json
[{"type":"text","text":"내용","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
