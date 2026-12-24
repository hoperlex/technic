import { useEffect } from 'react';
import { Form, type FormInstance } from 'antd';
import type { CostTargetKey } from '@technic/contracts';
import type { FormValues } from '@features/vehicle-request-editor';

interface Input {
  open: boolean;
  soleCustomerKey: CostTargetKey | null;
  form: FormInstance<FormValues>;
}

/**
 * The single available customer is put into the field by the form: a disabled `AutoSelect`
 * deliberately does not fill itself (R3a, K6). This is a standing invariant of the open form, not a
 * step of opening it. The field is locked whenever there is at most one option, so nobody can fix
 * an empty value in it — and it empties after opening too: a type switch drops a customer the new
 * type does not offer, a directory may arrive after the click, a restored draft may carry none.
 */
export function useSoleCustomerSync({ open, soleCustomerKey, form }: Input) {
  const value = Form.useWatch('customerKey', form);
  useEffect(() => {
    if (!open || !soleCustomerKey) return;
    // The store, not `value`: an effect declared earlier may have filled the field in this commit.
    if (form.getFieldValue('customerKey')) return;
    form.setFieldsValue({ customerKey: soleCustomerKey });
  }, [open, soleCustomerKey, value, form]);
}
