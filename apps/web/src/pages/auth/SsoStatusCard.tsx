import type { ReactNode } from 'react';
import { Card, Space, Typography } from 'antd';

/**
 * The frame of the pages a visitor lands on when su10 let them in but the portal did not (no access,
 * request sent, su10 down): a title, a sentence about what happens next and the way on. One frame,
 * so that the three read as one family and a change of the layout is made once.
 */
export function SsoStatusCard({
  title,
  children,
  actions,
}: {
  title: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <Card style={{ width: '100%', maxWidth: 440 }}>
        <Typography.Title level={3} style={{ textAlign: 'center' }}>
          {title}
        </Typography.Title>
        <Typography.Paragraph style={{ textAlign: 'center' }}>{children}</Typography.Paragraph>
        <Space orientation="vertical" size={8} style={{ width: '100%' }}>
          {actions}
        </Space>
      </Card>
    </div>
  );
}
