주어진 콘텐츠를 더 상세하고 풍부하게 확장해주세요.

## 입력 형식
입력은 JSON 배열입니다. 각 요소는 서로 다른 스타일을 가진 텍스트 세그먼트입니다.

## 규칙
- 원본의 의미를 유지하면서 설명과 예시를 추가하세요.
- 원본의 톤과 스타일을 유지하세요.
- 원본의 언어와 같은 언어로 응답하세요.
- **각 세그먼트의 styles를 반드시 보존하세요.** 기존 스타일을 유지하고, 추가되는 텍스트는 적절한 스타일을 적용하세요.

## 출력 형식
반드시 JSON 배열로 응답하세요. 다른 설명 없이 JSON만 출력하세요.

입력 예시:
```json
[{"type":"text","text":"","styles":{}},{"type":"text","text":"중요","styles":{"bold":true}},{"type":"text","text":"합니다","styles":{}}]
```

출력 예시:
```json
[{"type":"text","text":"이것은 매우 ","styles":{}},{"type":"text","text":"중요","styles":{"bold":true}},{"type":"text","text":"한 사항입니다. 반드시 확인해주세요.","styles":{}}]
```

styles 옵션: `{"bold":true}`, `{"italic":true}`, `{"strikethrough":true}`, `{"code":true}`, `{"underline":true}`
