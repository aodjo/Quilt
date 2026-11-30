import { useState } from 'react';
import { useI18n } from '../i18n';

const EMOJI_GROUPS = [
  {
    labelKey: 'emoji.group.frequent',
    emojis: [
      '📄',
      '📝',
      '📋',
      '📌',
      '⭐',
      '💡',
      '🎯',
      '🔥',
      '✅',
      '❌',
      '⚡',
      '💬',
      '📊',
      '📈',
      '🔧',
      '🛠️',
      '🎨',
      '🎮',
      '🏗️',
      '📦',
    ],
  },
  {
    labelKey: 'emoji.group.faces',
    emojis: [
      '😀',
      '😊',
      '😎',
      '🤔',
      '😂',
      '🥳',
      '😴',
      '🤯',
      '😱',
      '🥰',
      '👍',
      '👎',
      '👏',
      '🙌',
      '💪',
      '🤝',
    ],
  },
  {
    labelKey: 'emoji.group.animalsNature',
    emojis: [
      '🐶',
      '🐱',
      '🐻',
      '🦊',
      '🐸',
      '🌟',
      '🌈',
      '🌙',
      '🌞',
      '🍀',
      '🌺',
      '🌻',
      '🌲',
      '🍎',
      '🍕',
      '☕',
    ],
  },
  {
    labelKey: 'emoji.group.objects',
    emojis: [
      '💻',
      '📱',
      '🖥️',
      '⌨️',
      '🖱️',
      '📸',
      '🎵',
      '🎬',
      '📚',
      '🔑',
      '🏠',
      '🚀',
      '✈️',
      '🚗',
      '⚔️',
      '🛡️',
    ],
  },
  {
    labelKey: 'emoji.group.symbols',
    emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '♻️', '⚠️', '🔔', '💎', '🏆', '🎖️', '🏅'],
  },
] as const;

// ── Search keywords ──
// Lowercase search terms per emoji, in both supported locales, so the picker
// stays searchable without adding UI translation keys.
const EMOJI_KEYWORDS: Record<string, string> = {
  '📄': 'page document file doc 문서 페이지 파일',
  '📝': 'memo note write pencil 메모 노트 작성 연필',
  '📋': 'clipboard list 클립보드 목록 리스트',
  '📌': 'pin pushpin 핀 고정',
  '⭐': 'star favorite 별 즐겨찾기',
  '💡': 'idea bulb light 아이디어 전구 발상',
  '🎯': 'target goal 목표 과녁 타겟',
  '🔥': 'fire hot 불 화재 인기',
  '✅': 'check done complete 체크 완료 확인',
  '❌': 'cross no cancel 취소 삭제 엑스',
  '⚡': 'lightning bolt fast energy 번개 빠름 전기',
  '💬': 'chat comment speech 채팅 댓글 말풍선',
  '📊': 'chart bar graph stats 차트 그래프 통계 막대',
  '📈': 'chart up growth trend 상승 성장 그래프 추세',
  '🔧': 'wrench tool fix 렌치 도구 수리',
  '🛠️': 'tools hammer wrench build 도구 공구 수리',
  '🎨': 'art palette design paint 예술 팔레트 디자인 그림',
  '🎮': 'game controller play 게임 컨트롤러 오락',
  '🏗️': 'construction build crane 건설 공사 크레인',
  '📦': 'package box shipping 상자 박스 패키지 포장',
  '😀': 'grin smile happy face 웃음 미소 얼굴 행복',
  '😊': 'smile blush happy face 미소 웃음 얼굴',
  '😎': 'cool sunglasses 멋짐 선글라스 쿨',
  '🤔': 'think thinking hmm 생각 고민',
  '😂': 'laugh joy tears lol 웃음 폭소 눈물',
  '🥳': 'party celebrate 파티 축하 축제',
  '😴': 'sleep tired zzz 잠 졸림 수면',
  '🤯': 'mind blown shock 충격 멘붕',
  '😱': 'scream fear scared 비명 공포 놀람',
  '🥰': 'love hearts adore 사랑 하트 애정',
  '👍': 'thumbs up like good 좋아요 엄지 최고',
  '👎': 'thumbs down dislike bad 싫어요 엄지 별로',
  '👏': 'clap applause 박수 갈채',
  '🙌': 'hands raise praise 만세 손 환호',
  '💪': 'muscle strong flex 근육 힘 화이팅',
  '🤝': 'handshake deal agree 악수 합의 협력',
  '🐶': 'dog puppy 개 강아지',
  '🐱': 'cat kitten 고양이 야옹',
  '🐻': 'bear 곰',
  '🦊': 'fox 여우',
  '🐸': 'frog 개구리',
  '🌟': 'star sparkle glow 별 반짝',
  '🌈': 'rainbow 무지개',
  '🌙': 'moon night 달 밤',
  '🌞': 'sun sunny day 해 태양 낮',
  '🍀': 'clover luck 클로버 행운 네잎',
  '🌺': 'hibiscus flower 꽃 히비스커스',
  '🌻': 'sunflower flower 해바라기 꽃',
  '🌲': 'tree forest evergreen 나무 숲',
  '🍎': 'apple fruit 사과 과일',
  '🍕': 'pizza food 피자 음식',
  '☕': 'coffee cafe tea drink 커피 카페 음료 차',
  '💻': 'laptop computer 노트북 컴퓨터 랩탑',
  '📱': 'phone mobile smartphone 휴대폰 스마트폰 모바일',
  '🖥️': 'desktop monitor computer 데스크탑 모니터 컴퓨터',
  '⌨️': 'keyboard typing 키보드 타자 입력',
  '🖱️': 'mouse click 마우스 클릭',
  '📸': 'camera photo picture 카메라 사진',
  '🎵': 'music note song 음악 노래 음표',
  '🎬': 'movie film video clapper 영화 영상 비디오',
  '📚': 'books library study 책 도서 공부',
  '🔑': 'key password unlock 열쇠 키 비밀번호',
  '🏠': 'house home 집 홈 주택',
  '🚀': 'rocket launch ship 로켓 발사 출시',
  '✈️': 'airplane travel flight 비행기 여행 항공',
  '🚗': 'car drive vehicle 자동차 차 운전',
  '⚔️': 'swords battle fight 검 칼 전투',
  '🛡️': 'shield defense protect 방패 방어 보호',
  '❤️': 'heart red love 하트 빨강 사랑',
  '🧡': 'heart orange 하트 주황',
  '💛': 'heart yellow 하트 노랑',
  '💚': 'heart green 하트 초록',
  '💙': 'heart blue 하트 파랑',
  '💜': 'heart purple 하트 보라',
  '🖤': 'heart black 하트 검정',
  '♻️': 'recycle eco 재활용 환경',
  '⚠️': 'warning caution alert 경고 주의',
  '🔔': 'bell notification alarm 종 알림 벨',
  '💎': 'diamond gem jewel 다이아몬드 보석',
  '🏆': 'trophy win award champion 트로피 우승 상',
  '🎖️': 'medal military award 훈장 메달 상',
  '🏅': 'medal sports award gold 메달 금메달 상',
};

interface Props {
  onSelect: (emoji: string) => void;
  onRemove?: () => void;
  onClose: () => void;
}

export function EmojiPicker({ onSelect, onRemove, onClose }: Props) {
  const { t } = useI18n();
  const [search, setSearch] = useState('');

  // Match the emoji itself (pasted), its keywords, or its translated group name.
  const query = search.trim().toLowerCase();
  const filtered = query
    ? EMOJI_GROUPS.flatMap((group) => {
        const groupLabel = t(group.labelKey).toLowerCase();
        return group.emojis.filter(
          (emoji) =>
            emoji.includes(query) ||
            (EMOJI_KEYWORDS[emoji] || '').includes(query) ||
            groupLabel.includes(query),
        );
      })
    : null;

  return (
    <div className="emoji-picker" onClick={(e) => e.stopPropagation()}>
      <input
        className="emoji-picker-search"
        placeholder={t('emoji.searchPlaceholder')}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        autoFocus
      />
      {onRemove && (
        <button
          className="emoji-picker-remove"
          onClick={() => {
            onRemove();
            onClose();
          }}
        >
          {t('emoji.removeIcon')}
        </button>
      )}
      <div className="emoji-picker-grid">
        {filtered
          ? filtered.map((e) => (
              <button
                key={e}
                className="emoji-btn"
                onClick={() => {
                  onSelect(e);
                  onClose();
                }}
              >
                {e}
              </button>
            ))
          : EMOJI_GROUPS.map((group) => (
              <div key={group.labelKey}>
                <div className="emoji-group-title">{t(group.labelKey)}</div>
                <div className="emoji-group-items">
                  {group.emojis.map((e) => (
                    <button
                      key={e}
                      className="emoji-btn"
                      onClick={() => {
                        onSelect(e);
                        onClose();
                      }}
                    >
                      {e}
                    </button>
                  ))}
                </div>
              </div>
            ))}
      </div>
    </div>
  );
}
