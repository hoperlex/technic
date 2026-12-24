import { useState, type ReactNode } from 'react';
import { App, Form } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CREDENTIAL_TYPE_CODES, formatSnils, type DriverDto } from '@technic/contracts';
import {
  driverErrorMessage as errorMessage,
  driverJobTitlesQuery,
  driverKeys,
  driversApi,
  type DriverDocumentActions,
  useLicenseCategoryOptions,
} from '@entities/driver';
import { garageKeys } from '@entities/garage';
import { departmentKeys } from '@entities/department';
import { userAccountKeys } from '@entities/user-account';
import { DriverEditorModal } from '../ui/DriverEditorModal';
import type { DriverDocumentFormValues, DriverFormValues } from './types';

const DATE = 'YYYY-MM-DD';

const documentBody = (values: DriverDocumentFormValues) => ({
  series: values.series ?? '',
  number: values.number,
  issuedOn: values.issuedOn?.format(DATE) ?? null,
  expiresOn: values.expiresOn?.format(DATE) ?? null,
  categories: (values.categoryIds ?? []).map((categoryId) => ({ categoryId })),
});

/** The checked documents in the dictionary order; unchecked blocks are not sent at all. */
function documentsBody(values: DriverFormValues) {
  const [license, secondLicense] = CREDENTIAL_TYPE_CODES.flatMap((credentialType) => {
    const filled = values.documents?.[credentialType];
    return values.documentTypes?.includes(credentialType) && filled
      ? [{ credentialType, ...documentBody(filled) }]
      : [];
  });
  return { ...(license ? { license } : {}), ...(secondLicense ? { secondLicense } : {}) };
}

interface Options {
  documentActions: DriverDocumentActions;
}

export interface DriverEditorController {
  actions: {
    create: () => void;
    edit: (record: DriverDto) => void;
  };
  node: ReactNode;
}

/**
 * Own the driver card form and the create/update command (ADR 0037, ADR 0095).
 *
 * A new card is created together with its driver license: a driver without a document is not
 * offered when a request is moved into work and silently disappears from that form, so the document
 * is asked for right away rather than «some day later».
 */
export function useDriverEditor({ documentActions }: Options): DriverEditorController {
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [record, setRecord] = useState<DriverDto | null>(null);
  const [form] = Form.useForm<DriverFormValues>();
  const driverLicenseOptions = useLicenseCategoryOptions('driver_license');
  const tractorLicenseOptions = useLicenseCategoryOptions('tractor_license');
  // Suggestions are the titles already present on cards: there is no job title dictionary.
  const { data: jobTitles } = useQuery({ ...driverJobTitlesQuery(), enabled: open });

  const create = () => {
    setRecord(null);
    form.resetFields();
    form.setFieldsValue({ jobTitle: 'Водитель', documentTypes: ['driver_license'] });
    setOpen(true);
  };

  const edit = (driver: DriverDto) => {
    setRecord(driver);
    form.resetFields();
    form.setFieldsValue({
      lastName: driver.lastName,
      firstName: driver.firstName,
      middleName: driver.middleName,
      snils: formatSnils(driver.snils),
      phone: driver.phone,
      email: driver.email,
      personnelNo: driver.personnelNo,
      jobTitle: driver.jobTitle,
      comment: driver.comment,
    });
    setOpen(true);
  };

  const save = useMutation({
    mutationFn: (values: DriverFormValues) => {
      const base = {
        lastName: values.lastName,
        firstName: values.firstName,
        middleName: values.middleName ?? '',
        snils: values.snils,
        phone: values.phone ?? '',
        email: values.email ?? '',
        personnelNo: values.personnelNo ?? '',
        comment: values.comment ?? '',
      };
      const jobTitle = values.jobTitle?.trim() ?? '';
      if (record) {
        return driversApi.update(record.id, {
          ...base,
          // Only a changed title is sent: the update writes it into every open employment.
          ...(jobTitle === record.jobTitle ? {} : { jobTitle }),
          version: record.version,
        });
      }
      return driversApi.create({ ...base, jobTitle, ...documentsBody(values) });
    },
    onSuccess: () => {
      message.success('Сохранено');
      void queryClient.invalidateQueries({ queryKey: driverKeys.root });
      void queryClient.invalidateQueries({ queryKey: garageKeys.root });
      // The card owns the name and the phone, so the server copies both into the live account of
      // the same person — under its own cache root, not covered by driverKeys.root. Without this
      // the «Пользователи» tab and every account picker keep the old name. Of the directory's doors
      // only this one writes to users: purging refuses while a live account points at the person.
      void queryClient.invalidateQueries({ queryKey: userAccountKeys.root });
      // A department embeds each head's account name, which this edit can rewrite.
      void queryClient.invalidateQueries({ queryKey: departmentKeys.root });
      setOpen(false);
    },
    onError: (error) => message.error(errorMessage(error)),
  });

  const editorDocumentActions: DriverDocumentActions = {
    ...documentActions,
    onReplace: (driver, type) => {
      // The replacement modal takes over; keeping both modals open traps focus in the card.
      setOpen(false);
      documentActions.onReplace(driver, type);
    },
  };

  return {
    actions: { create, edit },
    node: (
      <DriverEditorModal
        open={open}
        record={record}
        form={form}
        documentActions={editorDocumentActions}
        categoryOptions={{
          driver_license: driverLicenseOptions,
          tractor_license: tractorLicenseOptions,
        }}
        jobTitles={(jobTitles ?? []).map((item) => item.jobTitle)}
        pending={save.isPending}
        onCancel={() => setOpen(false)}
        onSubmit={(values) => save.mutate(values)}
      />
    ),
  };
}
