import { Tag, Tooltip } from 'antd';
import { LinkOutlined } from '@ant-design/icons';
import type { ServiceRequestRepeatDto } from '@technic/contracts';
import { serviceRepeatHint, serviceRepeatTagLabel } from '../model/repeat';

/**
 * Other requests on the same unit within the window — «+2 по аппарату» at the request number
 * (ADR 0259).
 *
 * THERE ARE THREE STATES, NOT TWO, AND THEY ARE TOLD APART BY THE VERY ABSENCE OF THE FIELD. No mark
 * (`undefined`) — the window is off by setting, the request has no unit, or it is cancelled or
 * archived: there was nothing to count. `count: 0` — counted and found none. There is no tag in
 * either, but the states differ: in the second the mark works, and the list filter may be shown
 * to the person. One cannot tell whether the mark is on from a zero, which is why the field is
 * optional.
 *
 * THE TAG AND THE HINT ARE INSEPARABLE, like urgency next to it: «+2 по аппарату» without a period
 * is a statement with nothing to argue against. The hint stays on the phone as well: the badge of
 * the card has no second place to name the window.
 *
 * IT STARTS NOTHING: no urgency, no mail, no escalation — it only shows. The decision is the
 * person's, after looking at the neighbours behind the link of the card.
 */
export function RepeatTag({ repeat }: { repeat: ServiceRequestRepeatDto | undefined }) {
  if (!repeat || repeat.count <= 0) return null;
  return (
    <Tooltip title={serviceRepeatHint(repeat)}>
      <Tag color="orange" icon={<LinkOutlined />} style={{ marginInlineEnd: 0 }}>
        {serviceRepeatTagLabel(repeat)}
      </Tag>
    </Tooltip>
  );
}
