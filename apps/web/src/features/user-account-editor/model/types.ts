import type { CreateUserBody, MailOutcome, ROLES } from '@technic/contracts';
import type { DriverPersonBody } from '@entities/user-account';

/** Editable account fields; access scope remains mutually exclusive by the selected role. */
export interface UserFormValues {
  email: string;
  lastName: string;
  firstName: string;
  middleName?: string;
  /** Contact phone (ADR 0043) is optional: accounts created before it have none. */
  phone?: string;
  role: (typeof ROLES)[number];
  password?: string;
  /** Account objects (ADR 0039): an object-scoped role works on several sites at once. */
  constructionObjectIds?: string[];
  /** Account departments (ADR 0040): the second scope axis — instead of objects, not with them. */
  departmentIds?: string[];
  /**
   * Visa departments (ADR 0245), one per row; an empty row is the «+» button's fresh line and is
   * dropped on save. Not a scope axis: the account keeps the visibility of its role.
   */
  approvalDepartmentIds?: (string | undefined)[];
  /**
   * Account counterparty: required for an external executor (ADR 0010). Its type selects the module
   * the account works in — waste removal or vehicle orders (ADR 0038).
   */
  counterpartyId?: string | null;
  /**
   * Directory person (ADR 0102): the fourth scope axis and a mandatory condition for activating a
   * driver. This role has no objects, departments or counterparty — it works from the person card.
   */
  personId?: string;
  /** Confirmation of a full-name mismatch (R30): shown only when there is a mismatch. */
  confirmNameMismatch?: boolean;
  isActive: boolean;
  /** Whether to email the person about the granted access. Not always asked — see asksAboutMail. */
  notifyUser: boolean;
}

/**
 * A request-bound create (ADR 0266): the access-requests tab opens the ordinary account form to
 * make an account FOR a request. The editor knows nothing of requests — the tab supplies what is
 * specific to them, as a port, the way the archive purge is supplied to its shared dialog:
 *
 * — the person's e-mail and name that prefill the form (the administrator checks the split);
 * — the command that sends the form's body to the request's endpoint instead of `POST /users`;
 * — a look at the refusal first: `true` means the tab handled it (a taken address becomes an offer
 *   to link) and the form closes, `false` leaves the ordinary message.
 *
 * Importing the request slice here instead would put it into the first download of the accounts tab,
 * which the bundle budget does not allow.
 */
export interface RequestCreateSource {
  email: string;
  fullName: string;
  submit: (body: CreateUserBody & DriverPersonBody) => Promise<{ notified: MailOutcome }>;
  handleRefusal: (error: unknown) => boolean;
}
