import { describe, expect, it } from 'vitest';
import { stripQuotedReply } from '../src/services/service-reply-mail/quotes';

/**
 * The stripper of the reply intake (ADR 0258): what is left of a letter when the quoted letter
 * below it and the signature under it are cut. One case per shape the customer's mail clients
 * produce, and the cases that must NOT cut — a stripper that eats a reply is worse than one that
 * lets a quote through, because the raw letter is kept only for the retention period.
 */

const cut = (text: string): string => stripQuotedReply(text).text;

describe('stripQuotedReply — separators that end the text', () => {
  it('cuts at «-----Original Message-----» and keeps the reply above it', () => {
    const text = [
      'Картридж привезли, принтер работает.',
      '',
      '-----Original Message-----',
      'From: Служба оргтехники',
      'Sent: Monday, December 2, 2026 10:00 AM',
      'Subject: СО-12 · Заявка принята',
      '',
      'Заявка принята в работу.',
    ].join('\n');
    expect(cut(text)).toBe('Картридж привезли, принтер работает.');
  });

  it('cuts at the Russian banner and at «Forwarded message»', () => {
    expect(cut('Ответ\n\n-----Исходное сообщение-----\nОт: x\nстарое')).toBe('Ответ');
    expect(cut('Ответ\n\n---------- Forwarded message ---------\nFrom: x\nstarое')).toBe('Ответ');
    expect(cut('Ответ\n-------- Пересылаемое сообщение --------\n02.12.2026, 10:15')).toBe('Ответ');
  });

  it('cuts at an Outlook header block in English and Russian, and drops the rule above it', () => {
    const en = [
      'Done, thanks.',
      '',
      '________________________________',
      'From: Office <repair@example.ru>',
      'Sent: Monday, December 2, 2026 10:00 AM',
      'To: Ivan <ivan@example.ru>',
      'Subject: СО-12 · Заявка принята',
      '',
      'old text',
    ].join('\n');
    expect(cut(en)).toBe('Done, thanks.');
    const ru = [
      'Выезд завтра с утра.',
      '',
      '________________________________',
      'От: Служба <repair@example.ru>',
      'Отправлено: 2 декабря 2026 г. 10:00',
      'Кому: Иван',
      'Тема: СО-12 · Заявка принята',
      'старый текст',
    ].join('\n');
    expect(cut(ru)).toBe('Выезд завтра с утра.');
  });

  it('does not take a lone «From:» line for a header block', () => {
    const text = 'Сообщаю по заявке.\nОт: бухгалтерии нужен акт.\nПодпишите, пожалуйста.';
    expect(cut(text)).toBe(text);
  });
});

describe('stripQuotedReply — attributions and quoted lines', () => {
  it('drops «On … wrote:» with its quoted lines (Gmail, English)', () => {
    const text = [
      'Принято, ждём запчасть.',
      '',
      'On Mon, Dec 2, 2026 at 10:00 AM Office <repair@example.ru> wrote:',
      '',
      '> Заявка принята в работу.',
      '> Ждите звонка.',
    ].join('\n');
    expect(cut(text)).toBe('Принято, ждём запчасть.');
  });

  it('drops the Gmail attribution of a Russian account, ending with an address and a colon', () => {
    const text = [
      'Спасибо, всё работает.',
      '',
      'пн, 2 дек. 2026 г. в 14:30, Иван Иванов <ivan@example.ru>:',
      '> Сообщите, когда починят.',
    ].join('\n');
    expect(cut(text)).toBe('Спасибо, всё работает.');
  });

  it('drops the Yandex form: date, time, name in quotes and the address', () => {
    const text = [
      'Привезём в среду.',
      '',
      '02.12.2026, 10:15, "Иван Иванов" <ivan@example.ru>:',
      '> Когда привезёте картридж?',
    ].join('\n');
    expect(cut(text)).toBe('Привезём в среду.');
  });

  it('drops «пишет:» and «написал(а):»; with no quoted lines below, the rest is the quote', () => {
    // The word alone is not enough: a date or an address stands on the line in every client's form.
    expect(cut('Хорошо.\n\n02.12.2026 10:15, Иван Иванов пишет:\nКогда будет мастер?\nЖду.')).toBe(
      'Хорошо.',
    );
    expect(cut('Хорошо.\n\nИван Иванов <ivan@example.ru> пишет:\nКогда будет мастер?')).toBe(
      'Хорошо.',
    );
    expect(cut('Хорошо.\n\nИван Иванов <ivan@example.ru> написал(а):\n\nстарое')).toBe('Хорошо.');
  });

  it('joins an attribution wrapped over two lines', () => {
    const text = [
      'Да, подтверждаю.',
      '',
      'On Mon, Dec 2, 2026 at 10:00 AM, Office Support Team <repair@example.ru>',
      'wrote:',
      '> старое',
    ].join('\n');
    expect(cut(text)).toBe('Да, подтверждаю.');
  });

  it('keeps the answers written BETWEEN quoted lines', () => {
    const text = [
      'Отвечаю по пунктам.',
      'On Mon, Dec 2, 2026 at 10:00 AM, Office <repair@example.ru> wrote:',
      '> Аппарат на гарантии?',
      'Нет, гарантия закончилась.',
      '> Нужен выезд?',
      'Да, нужен.',
    ].join('\n');
    expect(cut(text)).toBe('Отвечаю по пунктам.\nНет, гарантия закончилась.\nДа, нужен.');
  });

  it('drops bare quoted lines that have no attribution', () => {
    expect(cut('Ответ\n> цитата\n>> цитата цитаты\nещё ответ')).toBe('Ответ\nещё ответ');
  });

  it('keeps the text below a sentence of the reply that merely ends with «писал:» or «wrote:»', () => {
    // Without a date or an address the line is prose; cutting there would drop the whole answer.
    for (const line of ['Как я уже писал:', 'Он написал:', 'Мастер пишет:', 'As he wrote:']) {
      const text = `${line}\nнужен новый барабан и два картриджа`;
      expect(cut(text), line).toBe(text);
    }
  });

  it('keeps an ordinary line that merely ends with a colon', () => {
    const text = 'Нужны следующие позиции:\n- картридж\n- барабан';
    expect(cut(text)).toBe(text);
  });
});

describe('stripQuotedReply — signatures', () => {
  it('cuts at the «-- » delimiter, with or without the trailing space', () => {
    expect(cut('Привезём завтра.\n-- \nИван, сервис\n+7 900 000-00-00')).toBe('Привезём завтра.');
    expect(cut('Привезём завтра.\n--\nИван')).toBe('Привезём завтра.');
  });

  it('cuts a formal sign-off and the signature under it', () => {
    const text = 'Запчасть заказана.\n\nС уважением,\nИван Петров\nинженер\n+7 900 000-00-00';
    expect(cut(text)).toBe('Запчасть заказана.');
    expect(cut('Ok.\nBest regards,\nIvan')).toBe('Ok.');
  });

  it('cuts the footer of a phone', () => {
    expect(cut('Буду к обеду.\n\nОтправлено с iPhone')).toBe('Буду к обеду.');
    expect(cut('Будем завтра.\n\nSent from my iPhone')).toBe('Будем завтра.');
    expect(cut('Буду.\n\nПолучено из Яндекс.Почты')).toBe('Буду.');
  });

  it('cuts the known footers of mail applications, as the last line or the last two', () => {
    for (const footer of [
      'Отправлено из мобильной Почты Mail.ru',
      'Отправлено из мобильной Почты Mail.ru для Android',
      'Отправлено из приложения Яндекс Почта',
      'Отправлено из Яндекс.Почты',
      'Отправлено с моего iPhone',
      'Отправлено с Android',
      'Отправлено с моего устройства Samsung',
      'Sent from my Android phone',
      'Get Outlook for Android',
    ]) {
      expect(cut(`Буду к обеду.\n\n${footer}`), footer).toBe('Буду к обеду.');
    }
    expect(cut('Буду к обеду.\n\nGet Outlook for iOS\nSent from my iPhone')).toBe('Буду к обеду.');
  });

  it('keeps a sentence that begins like a footer but is not one, even as the last lines of a short reply', () => {
    for (const text of [
      'Добрый день.\nОтправлено с курьером вчера, трек 123.\nИван',
      'Добрый день.\nПолучено с замечаниями, акт вернули.\nИван',
      'Добрый день.\nОтправлено из склада на Люблинской.\nИван',
      'Привезли картридж.\nSent from the warehouse yesterday.',
      'Привезли картридж.\nОтправлено с курьером вчера.',
    ]) {
      expect(cut(text), text).toBe(text);
    }
  });

  it('cuts a sign-off only with a short signature under it: a letter that goes on stays whole', () => {
    const goingOn = [
      'Добрый день.',
      'С уважением,',
      'Это я обещал вам вчера. Теперь по делу:',
      '1. барабан не печатает',
      '2. лоток заедает',
      '3. нужен выезд',
      '4. нужен новый картридж',
      '5. счёт пришлите на почту',
    ].join('\n');
    expect(cut(goingOn)).toBe(goingOn);
    // Four lines — a name, a position, a phone, an address — is a signature.
    expect(
      cut(
        'Принято.\nС уважением,\nИван Петров\nинженер\n+7 900 000-00-00\nМосква, ул. Тестовая, 1',
      ),
    ).toBe('Принято.');
    // Five is not; and a later sign-off that does close the letter still cuts.
    const five = 'Принято.\nС уважением,\nИван\nинженер\n+7 900\nМосква\nofficemail';
    expect(cut(five)).toBe(five);
    expect(cut(`${five}\nС уважением,\nИван`)).toBe(five);
  });

  it('keeps a reply that consists only of a sign-off or of thanks', () => {
    expect(cut('С уважением, Иван')).toBe('С уважением, Иван');
    expect(cut('С уважением,')).toBe('С уважением,');
    expect(cut('Спасибо!')).toBe('Спасибо!');
  });

  it('keeps a sentence that only begins like a footer when it is far from the end', () => {
    const middle = ['Отправлено с курьером вчера.'];
    const filler = Array.from({ length: 14 }, (_, i) => `пункт ${i + 1}`);
    const text = [...middle, ...filler].join('\n');
    expect(cut(text)).toBe(text);
  });

  it('cuts the signature AFTER the quote was removed, in one pass', () => {
    const text = [
      'Принято.',
      '',
      'С уважением,',
      'Иван',
      '',
      '-----Original Message-----',
      'From: x',
      'старое',
    ].join('\n');
    expect(cut(text)).toBe('Принято.');
  });
});

describe('stripQuotedReply — edges', () => {
  it('leaves a plain letter alone and reports that nothing was cut', () => {
    const result = stripQuotedReply('Просто текст\nв две строки.');
    expect(result).toEqual({ text: 'Просто текст\nв две строки.', cut: false });
  });

  it('returns an empty text for a letter that is only a quotation, and says it cut', () => {
    const result = stripQuotedReply('> старое\n> ещё старое');
    expect(result).toEqual({ text: '', cut: true });
    expect(cut('-----Original Message-----\nFrom: x\nSent: y\nSubject: z\nтекст')).toBe('');
  });

  it('normalizes line endings, no-break spaces and runs of blank lines', () => {
    expect(cut('Строка один\r\n\r\n\r\n\r\nСтрока два  \r\n')).toBe('Строка один\n\nСтрока два');
  });

  it('is empty for empty input', () => {
    expect(stripQuotedReply('')).toEqual({ text: '', cut: false });
    expect(stripQuotedReply('  \n \n')).toEqual({ text: '', cut: false });
  });
});
