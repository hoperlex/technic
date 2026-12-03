import type { ReactNode } from 'react';
import { Badge, Dropdown, type MenuProps, Typography } from 'antd';
import { PortalLogo, UserAvatar } from '@shared/ui';

interface Props {
  /** Название открытого раздела: на телефоне подписи разделов в навигации сокращены. */
  title: string;
  userName?: string | null;
  /** Меню учётной записи — то же, что в подвале боковой панели на десктопе. */
  menu: MenuProps;
  /** Непрочитанные обновления портала (ADR 0077) — точкой на аватаре, см. ниже. */
  hasNews?: boolean;
  /**
   * The bell of the discussions (ADR 0255), built by the layout from the same number as the menu
   * badge; the bar only gives it a place — between the title and the account button.
   */
  bell?: ReactNode;
}

/**
 * Верхняя панель мобильного режима (ADR 0030). Заголовок отвечает «где я», аватар — «кто я»
 * и открывает меню учётной записи. Навигация по разделам сюда не попадает: она внизу, под
 * большим пальцем.
 */
export function MobileAppBar({ title, userName, menu, hasNews, bell }: Props) {
  return (
    <header className="mobile-appbar">
      <PortalLogo size={24} />
      <Typography.Text strong ellipsis className="mobile-appbar__title">
        {title}
      </Typography.Text>
      {bell}
      <Dropdown menu={menu} trigger={['click']} placement="bottomRight">
        <button type="button" className="mobile-appbar__account" aria-label="Учётная запись">
          {/* Точка продублирована на аватаре: на телефоне служебные пункты лежат внутри меню
              учётной записи (ADR 0030), а точка у пункта закрытого меню не извещает никого —
              её видит только тот, кто и без неё решил заглянуть в меню. */}
          <Badge dot={hasNews} offset={[-2, 2]}>
            <UserAvatar name={userName} size="small" />
          </Badge>
        </button>
      </Dropdown>
    </header>
  );
}
