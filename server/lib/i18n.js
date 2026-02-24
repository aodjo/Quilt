/**
 * Lightweight i18n helper for API responses.
 */

const DEFAULT_LOCALE = 'ko';
const SUPPORTED_LOCALES = new Set(['ko', 'en']);

const DICT = {
  ko: {
    common: {
      anonymous: '익명',
      unknown: '(알 수 없음)',
    },
    errors: {
      unauthorized: '로그인이 필요합니다.',
      forbidden: '권한이 없습니다.',
      notFound: '찾을 수 없습니다.',
      internal: '서버 오류가 발생했습니다.',
      timeout: '타임아웃',
      network: '네트워크 오류',
    },
    auth: {
      loginRequiredFields: '아이디와 비밀번호를 입력하세요.',
      loginInvalidCredentials: '아이디 또는 비밀번호가 잘못되었습니다.',
      loginFailed: '로그인에 실패했습니다.',
      changePasswordRequiredFields: '현재 비밀번호와 새 비밀번호를 입력하세요.',
      changePasswordTooShort: '새 비밀번호는 4자 이상이어야 합니다.',
      userNotFound: '사용자를 찾을 수 없습니다.',
      currentPasswordInvalid: '현재 비밀번호가 잘못되었습니다.',
      changePasswordFailed: '비밀번호 변경에 실패했습니다.',
      profileUpdateFailed: '프로필 변경에 실패했습니다.',
    },
    api: {
      imageOnly: '이미지 파일만 업로드할 수 있습니다.',
      teamNotMember: '팀 멤버가 아닙니다.',
      contentRequired: 'content 필드는 필수입니다.',
      orderRequired: 'order 필드는 필수입니다.',
      textRequired: 'text 필드는 필수입니다.',
      emojiRequired: 'emoji 필드는 필수입니다.',
      teamNameRequired: '팀 이름을 입력하세요.',
      teamOwnerOnlyUpdate: '팀 소유자만 수정할 수 있습니다.',
      teamOwnerOnlyDelete: '팀 소유자만 삭제할 수 있습니다.',
      usernameRequired: '아이디를 입력하세요.',
      teamOwnerCannotLeave: '팀 소유자는 탈퇴할 수 없습니다. 팀을 삭제하세요.',
      fileRequired: '파일이 없습니다.',
      urlRequired: 'url 파라미터가 필요합니다.',
      pageFetchFailed: '페이지를 불러올 수 없습니다.',
      rowNotFound: '행을 찾을 수 없습니다.',
    },
    ai: {
      requiredFields: 'provider, model, messages 필드는 필수입니다.',
      messagesEmpty: '메시지가 비어있습니다.',
      noValidMessages: '유효한 메시지가 없습니다.',
      apiKeyMissing: '{provider} API 키가 설정되지 않았습니다.',
      contextHeader: '[시스템 컨텍스트]\n아래는 사용자가 참조하도록 제공한 페이지 정보입니다.\n',
      contextCurrentPageTitle: '\n## 현재 페이지\n',
      contextTitleLine: '- 제목: {title}\n',
      contextIdLine: '- ID: {id}\n',
      contextContentHeader: '\n### 내용\n{content}\n',
      contextMentionHeader: '\n## 멘션된 페이지들\n',
      contextMentionTitle: '\n### {title}\n',
      contextEnd: '\n[컨텍스트 끝]',
      untitled: '(제목 없음)',
      noContent: '(내용 없음)',
      unknown: '(알 수 없음)',
    },
  },
  en: {
    common: {
      anonymous: 'Anonymous',
      unknown: '(Unknown)',
    },
    errors: {
      unauthorized: 'Authentication required.',
      forbidden: 'Forbidden.',
      notFound: 'Not found.',
      internal: 'Internal server error.',
      timeout: 'Timeout',
      network: 'Network error',
    },
    auth: {
      loginRequiredFields: 'Please enter username and password.',
      loginInvalidCredentials: 'Invalid username or password.',
      loginFailed: 'Failed to login.',
      changePasswordRequiredFields: 'Please enter current and new password.',
      changePasswordTooShort: 'New password must be at least 4 characters.',
      userNotFound: 'User not found.',
      currentPasswordInvalid: 'Current password is incorrect.',
      changePasswordFailed: 'Failed to change password.',
      profileUpdateFailed: 'Failed to update profile.',
    },
    api: {
      imageOnly: 'Only image files can be uploaded.',
      teamNotMember: 'You are not a member of this team.',
      contentRequired: 'content is required.',
      orderRequired: 'order is required.',
      textRequired: 'text is required.',
      emojiRequired: 'emoji is required.',
      teamNameRequired: 'Please enter a team name.',
      teamOwnerOnlyUpdate: 'Only team owner can update this team.',
      teamOwnerOnlyDelete: 'Only team owner can delete this team.',
      usernameRequired: 'Please enter a username.',
      teamOwnerCannotLeave: 'Team owner cannot leave. Delete the team instead.',
      fileRequired: 'No file provided.',
      urlRequired: 'url parameter is required.',
      pageFetchFailed: 'Unable to fetch the page.',
      rowNotFound: 'Row not found.',
    },
    ai: {
      requiredFields: 'provider, model, and messages are required.',
      messagesEmpty: 'Messages are empty.',
      noValidMessages: 'No valid messages found.',
      apiKeyMissing: '{provider} API key is not configured.',
      contextHeader: '[SYSTEM CONTEXT]\nThe following page data is provided for reference.\n',
      contextCurrentPageTitle: '\n## Current Page\n',
      contextTitleLine: '- Title: {title}\n',
      contextIdLine: '- ID: {id}\n',
      contextContentHeader: '\n### Content\n{content}\n',
      contextMentionHeader: '\n## Mentioned Pages\n',
      contextMentionTitle: '\n### {title}\n',
      contextEnd: '\n[END CONTEXT]',
      untitled: '(Untitled)',
      noContent: '(No content)',
      unknown: '(Unknown)',
    },
  },
};

/**
 * Normalizes locale to a supported one.
 *
 * @param {string|undefined|null} locale
 * @return {'ko'|'en'}
 */
function normalizeLocale(locale) {
  if (!locale) return DEFAULT_LOCALE;
  const lower = String(locale).toLowerCase();
  if (SUPPORTED_LOCALES.has(lower)) return lower;
  const base = lower.split('-')[0];
  if (SUPPORTED_LOCALES.has(base)) return base;
  return DEFAULT_LOCALE;
}

/**
 * Resolves locale from request.
 *
 * Priority: query.lang -> x-app-locale -> accept-language -> session.locale
 *
 * @param {import('express').Request} req
 * @return {'ko'|'en'}
 */
function resolveLocale(req) {
  const fromQuery = typeof req.query?.lang === 'string' ? req.query.lang : null;
  const fromHeader = req.headers['x-app-locale'] || req.headers['accept-language'];
  const fromSession = req.session?.locale;
  const headerLocale = Array.isArray(fromHeader) ? fromHeader[0] : fromHeader;
  return normalizeLocale(fromQuery || headerLocale || fromSession);
}

/**
 * Returns translated message for a key.
 *
 * @param {'ko'|'en'} locale
 * @param {string} key
 * @param {Record<string,string|number>} [params]
 * @return {string}
 */
function t(locale, key, params = {}) {
  const dict = DICT[locale] || DICT[DEFAULT_LOCALE];
  const fallbackDict = DICT[DEFAULT_LOCALE];

  const pick = (obj) => key.split('.').reduce((acc, k) => (acc && acc[k] !== undefined ? acc[k] : null), obj);
  let value = pick(dict);
  if (value === null || value === undefined) value = pick(fallbackDict);
  if (typeof value !== 'string') return key;

  return value.replace(/\{(\w+)\}/g, (_, token) => {
    const v = params[token];
    return v === undefined || v === null ? '' : String(v);
  });
}

/**
 * Express middleware that injects locale translator.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} _res
 * @param {import('express').NextFunction} next
 * @return {void}
 */
function i18nMiddleware(req, _res, next) {
  const locale = resolveLocale(req);
  req.locale = locale;
  if (req.session) req.session.locale = locale;
  req.t = (key, params) => t(locale, key, params);
  next();
}

module.exports = {
  normalizeLocale,
  resolveLocale,
  t,
  i18nMiddleware,
};

