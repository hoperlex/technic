/**
 * Оргтехника: единица учёта — что стоит по кабинетам и площадкам, за каким отделом закреплено и до
 * какого числа действует гарантия поставщика (ADR 0085). Здесь же перечень типов: сам по себе тип
 * ничего не значит и своей сущностью не становится (Р34).
 *
 * Снаружи берут `@entities/office-equipment` — внутренние модули слайса не видны, и перестроить
 * его можно, не трогая ни вкладку справочника, ни будущий модуль заявок на обслуживание.
 */
export {
  officeEquipmentApi,
  officeEquipmentConsumablesApi,
  officeEquipmentModelsApi,
  officeEquipmentSpecsApi,
  officeEquipmentTypesApi,
} from './api/officeEquipmentApi';
/**
 * Плановая закупка расходников (ADR 0146). В этом же слайсе, а не в своём: документ живёт только
 * при номенклатуре — он состоит из её позиций, считается по её остатку и потребности и открывается
 * с той же вкладки. Отдельный слайс развёл бы по двум входам то, что всегда зовут вместе.
 */
export { officeEquipmentPurchasesApi } from './api/officeEquipmentPurchasesApi';
export {
  officeEquipmentConsumableKeys,
  officeEquipmentKeys,
  officeEquipmentModelKeys,
  officeEquipmentPurchaseKeys,
  officeEquipmentTypeKeys,
} from './api/keys';
export {
  officeEquipmentActiveConsumablesQuery,
  officeEquipmentConsumablePickerQuery,
  officeEquipmentConsumableFilterQuery,
  officeEquipmentConsumablesForModelQuery,
  officeEquipmentModelOptionsQuery,
  officeEquipmentModelPickerQuery,
  officeEquipmentOptionsQuery,
  officeEquipmentPickedQuery,
  /**
   * Выбор предмета заявки — своя пара запросов со своими ключами (план
   * `docs/office-equipment-request-subject-plan.md`, Р1). Рядом с обычной выдачей, а не вместо неё:
   * ту спрашивают объединение кандидата и окно расходников заявки, и им нужны тип с моделью,
   * которых у проекции селектора нет.
   */
  officeEquipmentSelectorOptionsQuery,
  officeEquipmentSelectorPickedQuery,
  officeEquipmentSpecsQuery,
  officeEquipmentTypeOptionsQuery,
  officeEquipmentTypeRecordsQuery,
  type OfficeEquipmentOption,
  type OfficeEquipmentSelectorOption,
} from './api/queries';
export { EquipmentStateTag } from './ui/EquipmentStateTag';
/**
 * Список единиц: колонки таблицы и карточка строки на телефоне. В слое сущности, а не у вкладки
 * справочника, потому что потребителей стало два — справочник, где карточку ведут, и вкладка
 * «Техника» раздела «Орг.техника», где её эксплуатируют (Р73). Два описания одной строки разъехались
 * бы при первой правке.
 */
export {
  officeEquipmentCard,
  officeEquipmentColumns,
  numbersLine,
  type OfficeEquipmentGridActions,
} from './ui/officeEquipmentGrid';
export { WarrantyTag } from './ui/WarrantyTag';
/**
 * Характеристики модели в карточке единицы: «Цветность печати: Цветная» (план
 * `docs/office-equipment-specs-plan.md`). В слое сущности, потому что правило показа —
 * «незаполненное называется вслух, ненужное типу не показывается вовсе» — одно на все места.
 */
export { OfficeEquipmentSpecsView } from './ui/OfficeEquipmentSpecsView';
/**
 * Поля карточки единицы. Живут в слое сущности, а не у вкладки справочника: заводят единицу из
 * двух мест — из самого справочника и из формы заявки, когда техники в списке не нашлось, — и два
 * набора одиннадцати полей с правилом «нужен хотя бы один номер» разъехались бы при первой правке.
 */
export { OfficeEquipmentFields } from './ui/OfficeEquipmentFields';
/**
 * Форма модели аппарата (Р1). В слое сущности по той же причине, что и поля карточки: заводят
 * модель из двух мест — из окна «Модели аппаратов» и из самой карточки техники, когда нужной
 * модели в перечне не нашлось.
 */
export { OfficeEquipmentModelFormModal } from './ui/OfficeEquipmentModelFormModal';
export {
  officeEquipmentPayload,
  officeEquipmentUpdatePayload,
  type OfficeEquipmentFormValues,
} from './model/form';
/**
 * Предупреждение о выключении карточки (план кандидата, §13 Ф4). В слое сущности рядом с полями
 * формы, а не во вкладке справочника: гасят карточку той же галочкой, которую рисует
 * `OfficeEquipmentFields`, и второе окно с этой галочкой (проверка кандидата) обязано взять готовую
 * развилку, а не сложить свою из тех же признаков.
 */
export {
  officeEquipmentDeactivationWarning,
  useOfficeEquipmentDeactivationConfirm,
  type OfficeEquipmentDeactivationIntent,
  type OfficeEquipmentDeactivationWarning,
} from './model/deactivation';
export { officeEquipmentErrorMessage } from './model/errorMessage';
/** Site choices named without the code, the code kept searchable (ADR 0253). */
export { officeEquipmentObjectChoices } from './model/objectChoices';
