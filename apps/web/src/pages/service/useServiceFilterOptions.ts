import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { serviceCompanyOptionsQuery } from '@entities/counterparty';
import {
  officeEquipmentObjectChoices,
  officeEquipmentTypeOptionsQuery,
} from '@entities/office-equipment';
import { objectRecordsQuery } from '@entities/object';
import { departmentOptionsQuery } from '@entities/department';
import type { ServiceListFilters } from './serviceRequestFilters';

/**
 * The option lists of the request filters, each fetched only once its filter is in play.
 *
 * A list is wanted when the person opened its select (`reveal`) or when the saved set already
 * names a value: the second case is what lets a restored filter show a label instead of a raw
 * identifier. Opening the page without either costs no directory request at all.
 *
 * Every `…Ready` flag already includes «was asked for», so a caller pruning stale values can use it
 * as is: a list that was never requested is empty, and an empty list must not read as «the value
 * is gone».
 */
export function useServiceFilterOptions(
  params: ServiceListFilters,
  /** The equipment-type filter is on offer to this viewer on this device. */
  typesOffered: boolean,
) {
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const reveal = (key: string) => setOpened((previous) => new Set(previous).add(key));
  const wanted = (key: string, value?: string) => opened.has(key) || !!value;
  const objectsEnabled = wanted('objectId', params.objectId);
  const departmentsEnabled = wanted('departmentId', params.departmentId);
  const servicesEnabled = wanted('serviceCounterpartyId', params.serviceCounterpartyId);
  // No type list is fetched for a filter the phone does not show, even when a desktop-saved value
  // names one: the saved value is stripped from the phone query (`withoutPhoneHiddenParams`), not
  // pruned, so it is still there when the person returns to the desktop.
  const typesEnabled = typesOffered && wanted('equipmentTypeId', params.equipmentTypeId);

  const { data: objectOptions = [], isSuccess: objectsLoaded } = useQuery({
    ...objectRecordsQuery(false),
    select: officeEquipmentObjectChoices,
    enabled: objectsEnabled,
  });
  const { data: departmentOptions = [], isSuccess: departmentsLoaded } = useQuery({
    ...departmentOptionsQuery(),
    enabled: departmentsEnabled,
  });
  const {
    data: serviceOptions = [],
    isLoading: servicesLoading,
    isSuccess: servicesLoaded,
  } = useQuery({ ...serviceCompanyOptionsQuery(), enabled: servicesEnabled });
  // The equipment type directory has its own grant; a request-only service account would get 403.
  const { data: typeOptions = [], isSuccess: typesLoaded } = useQuery({
    ...officeEquipmentTypeOptionsQuery(),
    enabled: typesEnabled,
  });

  return {
    reveal,
    objectOptions,
    objectsReady: objectsEnabled && objectsLoaded,
    departmentOptions,
    departmentsReady: departmentsEnabled && departmentsLoaded,
    serviceOptions,
    servicesLoading,
    servicesReady: servicesEnabled && servicesLoaded,
    typeOptions,
    typesReady: typesEnabled && typesLoaded,
  };
}
