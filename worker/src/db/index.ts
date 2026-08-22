/**
 * The storage layer's public surface, in one place.
 *
 * Routes may import from here or straight from the individual modules — both
 * reach the same functions. What no route may do is talk to `c.env.DB`
 * directly: every statement in this application is written in this directory,
 * which is what keeps the "touch the minimum number of rows" rule enforceable.
 *
 * There is deliberately no readNamespace/writeNamespace equivalent. The old
 * storage layer read a whole table into JS and rewrote every row of it on any
 * mutation; on D1 that exceeds the per-invocation query budget and the
 * 100-parameter statement limit, so it is not ported, not wrapped, and must not
 * be reintroduced.
 */

export { canAccessPage, canAccessTrashMeta } from './access';
export type { AccessiblePageMeta } from './access';

export {
  getUserById,
  getUserByUsername,
  getUserByGoogleSub,
  getUserByEmail,
  listUsers,
  searchUsers,
  countUsers,
  insertUser,
  updateUser,
  deleteUser,
  rowToUser,
} from './users';

export {
  getPage,
  listPagesForUser,
  listChildPages,
  listPageTree,
  listSiblingPages,
  insertPage,
  updatePage,
  setPageOrders,
  deletePage,
  searchPages,
  getPageContent,
  setPageContent,
  listHistory,
  getHistoryVersion,
  addHistoryVersion,
  pruneHistory,
  rowToPage,
  HISTORY_KEEP_DEFAULT,
} from './pages';
export type { PageSearchResult, SiblingQuery } from './pages';

export {
  listComments,
  getComment,
  insertComment,
  deleteComment,
  setResolved,
  toggleReaction,
} from './comments';

export {
  getTeam,
  listTeamsForUser,
  insertTeam,
  updateTeam,
  deleteTeam,
  addMember,
  removeMember,
  getInvite,
  listInvitesForUsername,
  insertInvite,
  setInviteStatus,
  deleteInvite,
} from './teams';

export { listFavorites, toggleFavorite, removeFavoritesForPage } from './favorites';

export {
  listTrashForUser,
  getTrashItem,
  trashPage,
  restoreFromTrash,
  permanentDelete,
  emptyTrash,
} from './trash';
export type { TrashListEntry } from './trash';

export {
  getSession,
  putSession,
  deleteSession,
  deleteUserSessions,
  pruneExpiredSessions,
} from './sessions';

export {
  getAiKey,
  listAiProviders,
  setAiKey,
  deleteAiKey,
  getLoginBranding,
  setLoginBranding,
  getSsoConfig,
  setSsoConfig,
} from './config';
export type { AiProviderKey } from './config';

export { getKeyMaterial, getPublicKey, createKeyMaterial } from './keys';
export {
  listWrappers,
  addWrapper,
  deleteWrapper,
  touchWrapper,
  isWrapperMethod,
} from './vault-wrappers';

export { replacePageTokens, searchByTokens, clearPageTokens } from './search-index';
export type { SearchHit } from './search-index';

export { putOAuthState, consumeOAuthState, pruneOAuthStates } from './oauth';
export type { OAuthStateRecord } from './oauth';

export { recordLoginFailure, clearLoginFailures, isLoginLocked } from './throttle';
export type { ThrottleState } from './throttle';
