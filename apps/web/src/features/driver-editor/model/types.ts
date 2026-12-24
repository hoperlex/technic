import type { CredentialTypeCode } from '@technic/contracts';
import type dayjs from 'dayjs';

export interface DriverDocumentFormValues {
  series?: string;
  number: string;
  issuedOn?: dayjs.Dayjs;
  expiresOn?: dayjs.Dayjs;
  categoryIds?: string[];
}

export interface DriverFormValues {
  lastName: string;
  firstName: string;
  middleName?: string;
  snils: string;
  phone?: string;
  email?: string;
  personnelNo?: string;
  comment?: string;
  jobTitle?: string;
  /** Which documents the create form asks for; chosen by the user, not derived from the title. */
  documentTypes?: CredentialTypeCode[];
  documents?: Partial<Record<CredentialTypeCode, DriverDocumentFormValues>>;
}
