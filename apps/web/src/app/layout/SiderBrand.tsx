import type { ReactNode } from 'react';
import { PortalLogo } from '@shared/ui';

/** Padding of the row: the bell's side keeps clear of the collapse button that overlaps the seam. */
function rowPadding(collapsed: boolean, hasBell: boolean): string | number {
  if (collapsed) return hasBell ? '10px 0 4px' : 0;
  return hasBell ? '0 20px 0 16px' : '0 16px';
}

/**
 * The logo row of the sider, with the bell of the discussions in it when the person has one
 * (ADR 0255). The bell stands here, not in a header of its own. Expanded, it sits at the row's
 * trailing edge, short of the collapse button that overlaps the seam of the sider; collapsed, the
 * 64 px column has no room beside the logo (that same button covers its right edge), so the bell
 * goes under it and the row grows by the bell's height.
 */
export function SiderBrand({ collapsed, bell }: { collapsed: boolean; bell: ReactNode }) {
  return (
    <div
      style={{
        minHeight: 56,
        display: 'flex',
        flexDirection: collapsed ? 'column' : 'row',
        alignItems: 'center',
        gap: collapsed ? 2 : 10,
        padding: rowPadding(collapsed, Boolean(bell)),
        justifyContent: collapsed ? 'center' : 'flex-start',
      }}
    >
      <PortalLogo size={28} />
      {!collapsed && (
        <span
          style={{
            fontWeight: 600,
            fontSize: 18,
            letterSpacing: 1,
            lineHeight: 1.05,
            whiteSpace: 'nowrap',
          }}
        >
          АВТО
        </span>
      )}
      {bell && <span style={{ marginInlineStart: collapsed ? 0 : 'auto' }}>{bell}</span>}
    </div>
  );
}
