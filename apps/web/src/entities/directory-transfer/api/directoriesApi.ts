import type {
  DirectoryImportBody,
  DirectoryImportReportDto,
  DirectoryInfoDto,
  DirectoryKey,
} from '@technic/contracts';
import { apiDownload, apiFetch } from '@shared/api';

/**
 * Обмен справочниками через файл Excel (ADR 0073). Ручки общие на все справочники: какой именно
 * выгружается и загружается, задаёт ключ в адресе. Восемнадцать одноимённых ресурсов означали бы
 * восемнадцать мест, где один и тот же запрос назван по-своему.
 */
export const directoriesApi = {
  /** Список со счётчиками строк — им вкладка обмена и рисуется. */
  list: () => apiFetch<{ items: DirectoryInfoDto[] }>('/directories'),
  /**
   * Export as a workbook. In the same way as the waybill form: the route is closed by
   * `app.authenticate`, and the file goes through `apiDownload` for the error handling (a link
   * would open a refusal as raw JSON in a new tab); the cookie carries the session. The portal does
   * not invent the file name: the server puts the date of the export in it, and the fallback is
   * needed exactly when the header did not arrive.
   */
  exportFile: (key: DirectoryKey, title: string) =>
    apiDownload(`/directories/${key}/export`, `${title}.xlsx`),
  /**
   * Загрузка правленого файла. `dryRun` — обязательный первый шаг: одно нажатие меняет сотни
   * строк справочника, и сначала сервер отвечает отчётом, не записав ничего.
   */
  import: (key: DirectoryKey, body: DirectoryImportBody) =>
    apiFetch<DirectoryImportReportDto>(`/directories/${key}/import`, { method: 'POST', body }),
};
