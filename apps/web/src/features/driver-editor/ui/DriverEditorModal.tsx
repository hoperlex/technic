import {
  AutoComplete,
  Checkbox,
  DatePicker,
  Form,
  Input,
  Select,
  Typography,
  type FormInstance,
} from 'antd';
import {
  CREDENTIAL_TYPE_CODES,
  type CredentialTypeCode,
  credentialTypeLabels,
  EMAIL_FORMAT_MESSAGE,
  type DriverDto,
  isValidSnils,
  normalizeEmail,
  normalizeSnils,
  optionalEmailSchema,
  SNILS_CHECKSUM_MESSAGE,
  SNILS_MESSAGE,
} from '@technic/contracts';
import { PhoneField } from '@entities/user-account';
import { documentsBlock, type DriverDocumentActions } from '@entities/driver';
import { FormModal } from '@shared/ui';
import type { DriverFormValues } from '../model/types';

interface Option {
  value: string;
  label: string;
}

interface Props {
  open: boolean;
  record: DriverDto | null;
  form: FormInstance<DriverFormValues>;
  documentActions: DriverDocumentActions;
  categoryOptions: Record<CredentialTypeCode, Option[]>;
  jobTitles: string[];
  pending: boolean;
  onCancel: () => void;
  onSubmit: (values: DriverFormValues) => void;
}

// SNILS is typed the way it is printed; the checksum catches a single mistyped digit.
const snilsRules = [
  { required: true, message: 'Обязательное поле' },
  {
    validator: (_: unknown, value: string) => {
      if (!value) return Promise.resolve();
      const digits = normalizeSnils(value);
      if (!/^\d{11}$/u.test(digits)) return Promise.reject(new Error(SNILS_MESSAGE));
      if (!isValidSnils(digits)) return Promise.reject(new Error(SNILS_CHECKSUM_MESSAGE));
      return Promise.resolve();
    },
  },
];

/** Requisites of one document in the create form. */
function DocumentFields({ type, options }: { type: CredentialTypeCode; options: Option[] }) {
  const name = (field: string) => ['documents', type, field];
  // Only a driver license is worthless without categories (driverLicenseInputSchema).
  const isDriverLicense = type === 'driver_license';
  return (
    <>
      <Typography.Title level={5}>{credentialTypeLabels[type]}</Typography.Title>
      <Form.Item name={name('series')} label="Серия">
        <Input placeholder="99 39" />
      </Form.Item>
      <Form.Item name={name('number')} label="Номер" rules={[{ required: true }]}>
        <Input placeholder="482645" />
      </Form.Item>
      <Form.Item name={name('issuedOn')} label="Дата выдачи">
        <DatePicker style={{ width: '100%' }} format="DD.MM.YYYY" />
      </Form.Item>
      <Form.Item name={name('expiresOn')} label="Действительно до">
        <DatePicker style={{ width: '100%' }} format="DD.MM.YYYY" />
      </Form.Item>
      <Form.Item
        name={name('categoryIds')}
        label="Категории"
        rules={[{ required: isDriverLicense }]}
      >
        <Select
          mode="multiple"
          options={options}
          placeholder={isDriverLicense ? 'B, C, CE' : 'B, C, D, E'}
        />
      </Form.Item>
    </>
  );
}

/** Person editor; document commands remain ports owned by the document-management feature. */
export function DriverEditorModal({
  open,
  record,
  form,
  documentActions,
  categoryOptions,
  jobTitles,
  pending,
  onCancel,
  onSubmit,
}: Props) {
  const documentTypes = Form.useWatch('documentTypes', form) ?? [];
  return (
    <FormModal
      title={record ? 'Карточка водителя' : 'Новый водитель'}
      open={open}
      onCancel={onCancel}
      onSubmit={() => form.submit()}
      confirmLoading={pending}
      width={560}
    >
      <Form form={form} layout="vertical" onFinish={onSubmit}>
        <Form.Item name="lastName" label="Фамилия" rules={[{ required: true }]}>
          <Input />
        </Form.Item>
        <Form.Item name="firstName" label="Имя" rules={[{ required: true }]}>
          <Input />
        </Form.Item>
        <Form.Item name="middleName" label="Отчество">
          <Input />
        </Form.Item>
        <Form.Item
          name="snils"
          label="СНИЛС"
          rules={snilsRules}
          // Printed on the waybill — without it the waybill is invalid (Mintrans order No. 390).
          extra="Обязательный реквизит путевого листа"
        >
          <Input placeholder="112-233-445 95" />
        </Form.Item>
        <Form.Item name="jobTitle" label="Специальность" rules={[{ required: !record }]}>
          <AutoComplete
            options={jobTitles.map((value) => ({ value }))}
            // A title already in the field must not narrow the list to itself.
            showSearch={{
              filterOption: (input, option) =>
                jobTitles.includes(input) ||
                String(option?.value).toLowerCase().includes(input.toLowerCase()),
            }}
            placeholder="Выберите из списка или впишите"
          />
        </Form.Item>
        <Form.Item name="personnelNo" label="Табельный номер">
          <Input />
        </Form.Item>
        <PhoneField />
        <Form.Item
          name="email"
          label="Email"
          normalize={normalizeEmail}
          // Validate on blur, like the phone: a partially typed address is almost always invalid,
          // and a red field while typing tells the user nothing.
          validateTrigger="onBlur"
          rules={[
            () => ({
              validator: (_: unknown, value: unknown) =>
                optionalEmailSchema.safeParse(typeof value === 'string' ? value : '').success
                  ? Promise.resolve()
                  : Promise.reject(new Error(EMAIL_FORMAT_MESSAGE)),
            }),
          ]}
          extra="На него уходит задание на рейс; пусто — письма водителю не отправляются"
        >
          <Input placeholder="ivanov@example.ru" autoComplete="off" />
        </Form.Item>
        <Form.Item name="comment" label="Комментарий">
          <Input.TextArea rows={2} />
        </Form.Item>

        {record &&
          CREDENTIAL_TYPE_CODES.map((type) => documentsBlock(record, type, documentActions))}

        {!record && (
          <>
            <Form.Item
              name="documentTypes"
              label="Документы"
              extra="Без документа водитель не попадёт в выбор при переводе заявки в работу."
            >
              <Checkbox.Group
                options={CREDENTIAL_TYPE_CODES.map((code) => ({
                  value: code,
                  label: credentialTypeLabels[code],
                }))}
              />
            </Form.Item>
            {CREDENTIAL_TYPE_CODES.filter((type) => documentTypes.includes(type)).map((type) => (
              <DocumentFields key={type} type={type} options={categoryOptions[type]} />
            ))}
          </>
        )}
      </Form>
    </FormModal>
  );
}
