import type { AuthUser, Permission } from '@technic/contracts';

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthContextValue {
  user: AuthUser | null;
  status: AuthStatus;
  login: (email: string, password: string) => Promise<AuthUser>;
  /**
   * Sign out of this browser. An su10 session leaves through su10's end-session page: the returned
   * promise then never settles, because the page is going away and nothing after it (a `navigate`
   * to the login form, which would start the automatic redirect again) may run.
   */
  logout: () => Promise<void>;
  /** «Выйти везде»: every session of the account ends; an su10 session leaves like `logout`. */
  logoutAll: () => Promise<void>;
  setUser: (u: AuthUser) => void;
  refreshUser: () => Promise<void>;
  /**
   * Есть ли у текущего пользователя право — по списку, который посчитал и отдал сервер
   * (`AuthUser.permissions`, ADR 0106).
   *
   * Раньше здесь стояла общая матрица (ADR 0021): пока набор прав задавала роль, портал выводил
   * права сам, и оба ответа — свой и серверный — совпадали по построению. Со свободной сборкой
   * полномочий это перестало быть верным: состав набора живёт в базе (`grant_permissions`) и
   * заводится в проде, матрица его не знает и знать не должна — иначе она перестала бы быть данными
   * и начала зависеть от таблиц. Вывести права из роли клиент больше **не может**, поэтому он их
   * спрашивает: список приходит во всех четырёх ответах сессии.
   *
   * Интерфейс по-прежнему только скрывает недоступное: решение по запросу принимает сервер, на своём
   * субъекте. Список управляет ровно тем, что человек видит.
   */
  can: (permission: Permission) => boolean;
  /**
   * Открыт ли раздел (ADR 0062): право **и** непустая область, в которой оно применимо. Спрашивают
   * там, где решается «показывать ли раздел» — меню, маршруты, стартовая страница; действия внутри
   * раздела спрашивают `can`, потому что пустой область к тому моменту уже не бывает.
   */
  canUse: (permission: Permission) => boolean;
}
